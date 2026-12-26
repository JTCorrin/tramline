import {
	AGENT_FEATURES,
	type AgentHello,
	type PublicPort,
	type ServiceConfigPatch
} from '@tramline/contracts';
import { desc, eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { customDomain, deployment, installAdmin, node } from '../db/schema';
import { buildDesiredState } from '../nodes/desired';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, join, recordHello } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as changes from './changes';
import * as deployments from './deployments';
import * as domains from './domains';
import * as environments from './environments';
import { wantedPorts } from './machine-ports';
import * as nodes from './nodes';
import * as projects from './projects';
import * as services from './services';

const KEY = (n: number) => `${String(n).padStart(43, 'A')}=`;
const hello = (n: number, endpoint: string | null): AgentHello => ({
	protocol: 1,
	agentVersion: 'test',
	hostname: `box-${n}`,
	os: 'linux',
	arch: 'amd64',
	cpus: 4,
	memoryMb: 8192,
	docker: { version: '27.0.0' },
	features: [...AGENT_FEATURES],
	mesh: { publicKey: KEY(n), endpoint }
});
const anyone = ['0.0.0.0/0'];
const smtp: PublicPort = { port: 25, target: 12525, allow: anyone, proxyProtocol: true };
const imaps: PublicPort = { port: 993, target: 10993, allow: ['203.0.113.0/24'] };

/** A service at home, whose ports open on a public server: the edge node. */
function setup(vpsEndpoint: string | null = '203.0.113.9:51820') {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-fwd-')) };
	const vps = ensureLocalNode(ctx.db, ctx.settings.dataDir).node.id;
	recordHello(ctx.db, vps, hello(1, vpsEndpoint));
	const token = nodes.createJoinToken(ctx, { name: 'home' }, 'http://x').token;
	const home = join(ctx.db, token, hello(2, null)).nodeId;
	const project = projects.create(ctx, { name: 'Mail' });
	const env = environments.list(ctx, project.id)[0]!;
	const add = (networking: ServiceConfigPatch['networking'] = {}, on = home) => {
		const svc = services.create(ctx, {
			projectId: project.id,
			kind: 'image',
			source: { type: 'image', image: 'mailserver/docker-mailserver' }
		});
		services.stageConfig(ctx, svc.id, env.id, {
			build: { scan: 'off' },
			deploy: { node: on },
			networking: { publicPorts: [smtp, imaps], publicPortsNode: vps, ...networking }
		});
		return svc.id;
	};
	const latest = (id: string) =>
		ctx.db
			.select()
			.from(deployment)
			.where(eq(deployment.serviceId, id))
			.orderBy(desc(deployment.createdAt), desc(deployment.id))
			.get()!;
	const deploy = (status: 'active' | null = 'active') => {
		const made = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		for (const d of status ? made : []) {
			ctx.db.update(deployment).set({ status: 'active' }).where(eq(deployment.id, d.id)).run();
		}
		return made;
	};
	const on = (id: string) => buildDesiredState(ctx.db, testSecrets, ctx.settings, id);
	return { ctx, vps, home, project, env, add, latest, deploy, on };
}

describe('ports that open on another machine', () => {
	it('are passed on over the mesh, and not opened where the service runs', () => {
		const t = setup();
		const id = t.add();
		t.deploy();
		const front = t.on(t.vps);
		const [forward] = front.portForwards!;
		expect(front.portForwards).toHaveLength(1);
		expect(forward).toMatchObject({
			name: `tl-fwd-${t.env.id}-${id}`,
			host: `${t.vps}.mesh.tramline.internal`,
			network: `tl-mesh-${t.vps}`,
			ports: [
				{ port: 25, allow: anyone, proxyProtocol: true },
				{ port: 993, allow: ['203.0.113.0/24'], proxyProtocol: false }
			]
		});
		expect(front.networks).toContain(`tl-mesh-${t.vps}`);

		// each port arrives at the container port it's for, in the service's own network
		const back = t.on(t.home);
		expect(back.containers[0]).not.toHaveProperty('publicPorts');
		expect(back).not.toHaveProperty('portForwards');
		const alias = back.containers[0]!.aliases.at(-1);
		const home = t.ctx.db.select().from(node).where(eq(node.id, t.home)).get()!;
		for (const [i, p] of [smtp, imaps].entries()) {
			const port = forward!.ports[i]!.meshPort;
			expect(front.mesh!.forwards).toContainEqual({
				to: 'remote',
				port,
				address: home.meshAddress
			});
			expect(back.mesh!.forwards).toContainEqual({
				to: 'local',
				port,
				target: `${alias}:${p.target}`,
				network: back.containers[0]!.network
			});
		}
		// the provider's firewall opens for them on the machine in front
		expect(wantedPorts(t.ctx.db, t.vps).map((p) => p.port)).toEqual([25, 993]);
		expect(wantedPorts(t.ctx.db, t.home)).toEqual([]);
	});

	it('keep going to the live version until the next one is', () => {
		const t = setup();
		const id = t.add();
		t.deploy();
		const first = t.latest(id).id;
		services.stageConfig(t.ctx, id, t.env.id, { deploy: { memoryMb: 512 } });
		t.deploy(null);
		const second = t.latest(id).id;
		expect(second).not.toBe(first);
		const state = t.on(t.home);
		// nothing here holds the ports, so both versions may run
		expect(state.containers.map((c) => c.deploymentId).sort()).toEqual([first, second].sort());
		const targets = () =>
			t.on(t.home).mesh!.forwards.flatMap((f) => (f.to === 'local' ? [f.target] : []));
		const alias = (dep: string) =>
			state.containers.find((c) => c.deploymentId === dep)!.aliases.at(-1);
		expect(targets()).toContain(`${alias(first)}:12525`);
		t.ctx.db.update(deployment).set({ status: 'removed' }).where(eq(deployment.id, first)).run();
		t.ctx.db.update(deployment).set({ status: 'active' }).where(eq(deployment.id, second)).run();
		expect(targets()).toContain(`${alias(second)}:12525`);
	});

	it('bring the check for its certificate home, where its key stays', () => {
		const t = setup();
		const id = t.add({ certificate: 'mail.example.com' });
		t.ctx.db
			.insert(customDomain)
			.values({
				id: 'dom_1',
				serviceId: id,
				environmentId: t.env.id,
				hostname: 'mail.example.com',
				token: 'x',
				status: 'verified'
			})
			.run();
		t.deploy();
		const front = t.on(t.vps);
		const [check] = front.ingress.challenges!;
		expect(check!.host).toBe('mail.example.com');
		expect(front).not.toHaveProperty('certificates');
		const back = t.on(t.home);
		expect(back.certificates).toEqual([
			{ host: 'mail.example.com', containers: [back.containers[0]!.name] }
		]);
		const port = Number(check!.dial.split(':')[1]);
		expect(check!.dial).toBe(`${t.vps}.mesh.tramline.internal:${port}`);
		expect(front.mesh!.forwards.find((f) => f.port === port)).toMatchObject({ to: 'remote' });
		expect(back.mesh!.forwards.find((f) => f.port === port)).toMatchObject({
			target: `tramline-ingress-${t.home}:80`,
			network: `tl-mesh-${t.home}`
		});
		// what has to be reached, and be an edge node, is the machine in front
		expect(domains.list(t.ctx, id, t.env.id)[0]!.certificate!.node).toMatchObject({ edge: true });
		t.ctx.db.update(node).set({ edge: false }).where(eq(node.id, t.vps)).run();
		expect(t.on(t.vps).ingress).not.toHaveProperty('challenges');
	});
});

describe('the rules for them', () => {
	it('are for install admins, and copies leave them out', () => {
		const t = setup();
		const id = t.add();
		t.deploy();
		const copy = environments.create(t.ctx, {
			projectId: t.project.id,
			name: 'staging',
			copyFrom: t.env.id
		});
		expect(
			services.getConfig(t.ctx, id, copy.id).effective.networking.publicPortsNode ?? null
		).toBeNull();
		t.ctx.db.delete(installAdmin).run();
		expect(() =>
			services.stageConfig(t.ctx, id, t.env.id, { networking: { publicPortsNode: null } })
		).toThrow("install's admins");
	});

	it('hold the port on the machine in front, against services there and elsewhere', () => {
		const t = setup();
		t.add();
		t.deploy();
		t.add({ publicPorts: [{ port: 25, target: 25, allow: anyone }], publicPortsNode: null }, t.vps);
		expect(() => changes.deploy(t.ctx, t.env.id)).toThrow(/Port 25 on .* is used by/);
	});

	it('refuse client addresses where nothing passes them on, and a machine that is gone', () => {
		const t = setup();
		const id = t.add({ publicPortsNode: null });
		expect(() => changes.deploy(t.ctx, t.env.id)).toThrow('port 25 is set to pass on client');
		services.stageConfig(t.ctx, id, t.env.id, { networking: { publicPortsNode: 'node_gone' } });
		expect(() => changes.deploy(t.ctx, t.env.id)).toThrow('is gone: choose another');
	});

	it('wait for an agent in front that can, and for a way between the two', () => {
		const t = setup();
		const id = t.add();
		recordHello(t.ctx.db, t.vps, { ...hello(1, '203.0.113.9:51820'), features: ['public-ports'] });
		t.deploy(null);
		expect(t.latest(id).message).toContain("can't open ports for another machine");
		recordHello(t.ctx.db, t.vps, hello(1, '203.0.113.9:51820'));
		t.ctx.db.update(node).set({ meshEndpoint: null }).run();
		reconcile(t.ctx.db, t.ctx.settings);
		expect(t.latest(id).message).toContain("can't reach each other");
		t.ctx.db
			.update(node)
			.set({ meshEndpoint: '203.0.113.9:51820' })
			.where(eq(node.id, t.vps))
			.run();
		reconcile(t.ctx.db, t.ctx.settings);
		expect(t.latest(id).nodeId).toBe(t.home);
	});

	it('stay as they are now when an older version is deployed again', () => {
		const t = setup();
		const id = t.add();
		t.deploy();
		const old = t.latest(id);
		services.stageConfig(t.ctx, id, t.env.id, {
			networking: { publicPorts: [{ ...smtp, proxyProtocol: undefined }], publicPortsNode: null }
		});
		t.deploy();
		deployments.redeploy(t.ctx, old.id);
		expect(t.latest(id).config.networking).toMatchObject({ publicPortsNode: null });
	});
});
