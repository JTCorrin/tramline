import type { AgentHello } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { member, node as nodeTable, openKey, publicTunnel } from '../db/schema';
import { buildDesiredState, containerName } from '../nodes/desired';
import { meshExports } from '../nodes/mesh';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, recordHello, recordReport } from '../nodes/registry';
import { seedCtx, testSecrets } from '../testing';
import * as changes from './changes';
import * as domains from './domains';
import * as environments from './environments';
import * as open from './open';
import * as projects from './projects';
import { publicHosts } from './public-host';
import * as services from './services';

const hello: AgentHello = {
	protocol: 1,
	agentVersion: 'test',
	hostname: 'box',
	os: 'linux',
	arch: 'amd64',
	cpus: 4,
	memoryMb: 8192,
	docker: { version: '27.0.0' },
	features: ['tunnel', 'tunnel-routes', 'private-routes']
};

/** A live, private whoami on port 80 (no public domain), on the local node. */
function setup() {
	const ctx = seedCtx();
	ctx.settings = {
		...ctx.settings,
		baseDomain: 'apps.example.com',
		publicUrl: 'https://tramline.example.com',
		dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-open-'))
	};
	const { node } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, node.id, hello);
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const svc = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		source: { type: 'image', image: 'traefik/whoami' },
		name: 'Studio'
	});
	services.stageConfig(ctx, svc.id, env!.id, {
		networking: { port: 80 },
		build: { scan: 'off' }
	});
	const [dep] = changes.deploy(ctx, env!.id);
	reconcile(ctx.db, ctx.settings);
	recordReport(ctx.db, node.id, {
		revision: null,
		containers: [
			{
				name: containerName(dep!.id, 0),
				deploymentId: dep!.id,
				replica: 0,
				state: 'running',
				healthy: null,
				exitCode: null,
				restartCount: 0,
				error: null,
				startedAt: new Date(Date.now() - 10_000).toISOString()
			}
		]
	});
	reconcile(ctx.db, ctx.settings);
	const ingress = () => buildDesiredState(ctx.db, testSecrets, ctx.settings, node.id).ingress;
	const features = (features: string[]) => recordHello(ctx.db, node.id, { ...hello, features });
	return { ctx, env: env!, svc, ingress, features, nodeId: node.id, projectId: project.id };
}

/** Just enough of Cloudflare's DNS and tunnel APIs, with what was asked of them. */
function withTunnel() {
	const base = setup();
	base.ctx.db
		.insert(publicTunnel)
		.values({
			id: 'tunnel_1',
			provider: 'cloudflare',
			hostname: 'tramline.home.example',
			apiToken: testSecrets.encrypt('cf-token'),
			accountId: 'acct_1',
			zoneId: 'zone_1',
			zoneName: 'home.example',
			tunnelId: 'tun_1',
			dnsRecordId: 'rec_tunnel',
			tunnelToken: testSecrets.encrypt('eyJ-tunnel'),
			originUrl: 'http://192.168.1.10:3000',
			nodeId: base.nodeId
		})
		.run();
	const records = new Map<string, string>();
	const state = {
		records,
		ingress: [] as { hostname?: string; service: string }[],
		fail: false,
		/** Requests to the address itself, and how many it answers 404 before the edge has it. */
		probes: [] as string[],
		lateBy: 0,
		lookups: [] as string[],
		slow: 0
	};
	let next = 1;
	const ok = (result: unknown) => Response.json({ success: true, result });
	const fetcher = (async (input: string | URL, init?: RequestInit) => {
		if (state.fail) throw new Error('connection refused');
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		// the address itself, through Cloudflare: its Open page once the edge has the route
		if (url.hostname !== 'api.cloudflare.com') {
			state.probes.push(url.href);
			const served =
				[...records.values()].includes(url.hostname) && state.probes.length > state.lateBy;
			return new Response(served ? 'Opening…' : 'Not found', { status: served ? 200 : 404 });
		}
		const p = url.pathname.replace('/client/v4', '');
		if (p === '/zones/zone_1/dns_records' && method === 'GET') {
			const name = url.searchParams.get('name');
			return ok([...records.entries()].filter(([, n]) => n === name).map(([id]) => ({ id })));
		}
		if (p === '/zones/zone_1/dns_records' && method === 'POST') {
			const id = `rec_${next++}`;
			records.set(id, (JSON.parse(String(init!.body)) as { name: string }).name);
			return ok({ id });
		}
		const record = p.match(/^\/zones\/zone_1\/dns_records\/(.+)$/);
		if (record && method === 'DELETE') {
			records.delete(record[1]!);
			return ok({ id: record[1] });
		}
		if (p === '/accounts/acct_1/cfd_tunnel/tun_1/configurations' && method === 'PUT') {
			state.ingress = (
				JSON.parse(String(init!.body)) as { config: { ingress: typeof state.ingress } }
			).config.ingress;
			return ok({});
		}
		return new Response(null, { status: 404 });
	}) as typeof fetch;
	/** The zone's nameservers: they have a name once its record exists, `slow` lookups later. */
	const lookup = async (hostname: string, zone: string) => {
		state.lookups.push(`${hostname} @ ${zone}`);
		return [...records.values()].includes(hostname) && state.lookups.length > state.slow;
	};
	return { ...base, state, fetcher, lookup };
}

const keyOf = (url: string) => url.split('#')[1]!;

describe('opening a private service', () => {
	it('gives it an address through the tunnel, and lets in only the keys handed out', async () => {
		const { ctx, env, svc, ingress, state, fetcher, lookup } = withTunnel();
		const opened = await open.open(ctx, svc.id, env.id, { fetcher, lookup });
		expect(opened.hostname).toMatch(/^studio-[0-9a-f]{6}\.home\.example$/);
		expect(opened.url).toBe(`https://${opened.hostname}/.tramline/open#${keyOf(opened.url)}`);
		expect(keyOf(opened.url)).toMatch(/^[0-9a-f]{64}$/);
		expect(Date.parse(opened.expiresAt) - Date.now()).toBeGreaterThan(open.OPEN_KEY_MS - 60_000);

		// Tramline made its DNS record and tunnel route, as for a published domain
		expect([...state.records.values()]).toEqual([opened.hostname]);
		expect(state.ingress.map((r) => r.hostname)).toContain(opened.hostname);
		// served only on the tunnel listener, behind the gate, with a link back to Tramline
		expect(ingress().routes.map((r) => r.host)).not.toContain(opened.hostname);
		expect(ingress().tunnel!.routes).toEqual([
			expect.objectContaining({
				host: opened.hostname,
				gate: { keys: [keyOf(opened.url)], signIn: 'https://tramline.example.com' }
			})
		]);
		// the key is stored encrypted
		const stored = ctx.db.select().from(openKey).get()!;
		expect(stored.key).not.toContain(keyOf(opened.url));

		// opening it again keeps the address, and adds a key
		const again = await open.open(ctx, svc.id, env.id, { fetcher, lookup });
		expect(again.hostname).toBe(opened.hostname);
		expect(ingress().tunnel!.routes[0]!.gate!.keys.sort()).toEqual(
			[keyOf(opened.url), keyOf(again.url)].sort()
		);
		expect(state.records.size).toBe(1);
	});

	it('hands out an address through the tunnel only once the edge serves it', async () => {
		const { ctx, env, svc, state, fetcher, lookup } = withTunnel();
		state.lateBy = 2;
		const opened = await open.open(ctx, svc.id, env.id, { fetcher, lookup, pollMs: 1 });
		expect(state.probes).toEqual(Array(3).fill(`https://${opened.hostname}/.tramline/open`));
		// and gives up quietly: the page the browser lands on looks again by itself
		state.probes = [];
		state.lateBy = Infinity;
		const late = await open.open(ctx, svc.id, env.id, { fetcher, lookup, readyMs: 20, pollMs: 5 });
		expect(late.hostname).toBe(opened.hostname);
		expect(state.probes.length).toBeGreaterThan(1);
		// one that can't be reached at all is the same
		const unreachable = (async (input: string | URL, init?: RequestInit) =>
			new URL(String(input)).hostname === 'api.cloudflare.com'
				? fetcher(input, init)
				: Promise.reject(new Error('getaddrinfo ENOTFOUND'))) as typeof fetch;
		await expect(
			open.open(ctx, svc.id, env.id, { fetcher: unreachable, lookup, readyMs: 10, pollMs: 5 })
		).resolves.toMatchObject({ hostname: opened.hostname });
	});

	it('asks nothing about a new name until the zone’s own nameservers have it', async () => {
		const { ctx, env, svc, state, fetcher, lookup } = withTunnel();
		state.slow = 2;
		const opened = await open.open(ctx, svc.id, env.id, { fetcher, lookup, pollMs: 1 });
		expect(state.lookups).toEqual(Array(3).fill(`${opened.hostname} @ home.example`));
		expect(state.probes).toHaveLength(1);

		// never there in time: the address isn't requested at all, so no resolver caches its absence
		state.lookups = [];
		state.probes = [];
		state.slow = Infinity;
		await open.open(ctx, svc.id, env.id, { fetcher, lookup, readyMs: 20, pollMs: 5 });
		expect(state.lookups.length).toBeGreaterThan(1);
		expect(state.probes).toEqual([]);
	});

	it('looks names up at the zone’s own nameservers', async () => {
		// a real lookup, of a name that can't exist (RFC 2606): false, never an error
		await expect(open.atZoneNameservers('nothing.invalid', 'invalid')).resolves.toBe(false);
	});

	it("isn't one of the service's domains, nor its public one", async () => {
		const { ctx, env, svc, fetcher, lookup } = withTunnel();
		await open.open(ctx, svc.id, env.id, { fetcher, lookup });
		expect(domains.list(ctx, svc.id, env.id)).toEqual([]);
		const hosts = publicHosts(ctx.db, ctx.secrets, env.id);
		expect(hosts.current.get(svc.id)).toBeUndefined();
	});

	it('goes under the base domain without a tunnel, through the edge', async () => {
		const { ctx, env, svc, ingress } = setup();
		const opened = await open.open(ctx, svc.id, env.id);
		expect(opened.hostname).toMatch(/^studio-[0-9a-f]{6}\.apps\.example\.com$/);
		expect(opened.url).toMatch(
			/^https:\/\/studio-[0-9a-f]{6}\.apps\.example\.com\/\.tramline\/open#/
		);
		expect(ingress().routes).toContainEqual(
			expect.objectContaining({
				host: opened.hostname,
				custom: true,
				gate: { keys: [keyOf(opened.url)], signIn: 'https://tramline.example.com' }
			})
		);
		// and across the mesh, the export says it's gated
		const exported = meshExports(ctx.db).find((e) => e.serviceId === svc.id)!;
		expect(exported.hosts).toContainEqual(
			expect.objectContaining({ host: opened.hostname, gate: expect.any(String) })
		);
	});

	it('never gives the address to an agent that would serve it to anyone', async () => {
		const { ctx, env, svc, ingress, features, fetcher, lookup } = withTunnel();
		features(['tunnel', 'tunnel-routes']);
		await expect(open.open(ctx, svc.id, env.id, { fetcher, lookup })).rejects.toMatchObject({
			code: 'conflict',
			message:
				"To open private services, update the agent on local, which runs the tunnel's connector."
		});
		// made while the agent could, then the agent went back to an older one
		features(hello.features!);
		const opened = await open.open(ctx, svc.id, env.id, { fetcher, lookup });
		features(['tunnel', 'tunnel-routes']);
		expect(JSON.stringify(ingress())).not.toContain(opened.hostname);
	});

	it('says which edge needs a newer agent, without a tunnel', async () => {
		const { ctx, env, svc, features } = setup();
		features([]);
		await expect(open.open(ctx, svc.id, env.id)).rejects.toMatchObject({
			code: 'conflict',
			message: 'To open private services, update the agent on local.'
		});
		ctx.db.update(nodeTable).set({ edge: false }).run();
		await expect(open.open(ctx, svc.id, env.id)).rejects.toMatchObject({
			message:
				'Private services open through an edge node or the Cloudflare tunnel, and neither is online.'
		});
	});

	it('stops letting a key in once it expires, or its holder leaves the organization', async () => {
		const { ctx, env, svc, ingress } = setup();
		const first = await open.open(ctx, svc.id, env.id);
		const gateOf = () => ingress().routes.find((r) => r.host === first.hostname)!.gate!;
		expect(gateOf().keys).toEqual([keyOf(first.url)]);

		// expired: gone from the edge, and cleared out by the next open
		ctx.db
			.update(openKey)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.run();
		expect(gateOf().keys).toEqual([]);
		const second = await open.open(ctx, svc.id, env.id);
		expect(ctx.db.select().from(openKey).all()).toHaveLength(1);
		expect(gateOf().keys).toEqual([keyOf(second.url)]);

		// left the organization: the route stays, and lets nobody in
		ctx.db.delete(member).where(eq(member.userId, ctx.userId)).run();
		expect(gateOf()).toEqual({ keys: [], signIn: 'https://tramline.example.com' });
	});

	it('makes the address again when the tunnel it went through is gone', async () => {
		const { ctx, env, svc, fetcher, lookup } = withTunnel();
		const first = await open.open(ctx, svc.id, env.id, { fetcher, lookup });
		ctx.db.update(publicTunnel).set({ nodeId: null }).run();
		const after = await open.open(ctx, svc.id, env.id, { fetcher, lookup });
		expect(after.hostname).not.toBe(first.hostname);
		expect(after.hostname).toMatch(/\.apps\.example\.com$/);
	});

	it("leaves no address behind when Cloudflare won't take the route", async () => {
		const { ctx, env, svc, state, fetcher, lookup } = withTunnel();
		let calls = 0;
		const flaky = (async (input: string | URL, init?: RequestInit) => {
			// the record is made, then the tunnel's routes can't be updated
			if (String(input).includes('/configurations') && calls++ === 0) {
				throw new Error('connection reset');
			}
			return fetcher(input, init);
		}) as typeof fetch;
		await expect(open.open(ctx, svc.id, env.id, { fetcher: flaky, lookup })).rejects.toThrow(
			'connection reset'
		);
		expect(ctx.db.select().from(openKey).all()).toEqual([]);
		// the record it made goes again with the reconcile after it
		expect(state.records.size).toBe(0);
	});

	it('refuses a service without a port', async () => {
		const { ctx, env, projectId } = setup();
		const worker = services.create(ctx, {
			projectId,
			kind: 'image',
			source: { type: 'image', image: 'busybox' },
			name: 'worker'
		});
		await expect(open.open(ctx, worker.id, env.id)).rejects.toMatchObject({
			code: 'validation_failed',
			message: 'worker has no port to open. Set one under Settings → Networking, and deploy.'
		});
	});
});
