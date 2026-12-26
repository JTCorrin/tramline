import type { AgentHello, ServiceConfigPatch } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { container, deployment, node, serviceMove } from '../db/schema';
import { buildDesiredState } from '../nodes/desired';
import { whileLeaving } from '../nodes/placement';
import { reconcile } from '../nodes/reconciler';
import { authenticate, ensureLocalNode, join, recordHello, recordReport } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as changes from './changes';
import type { Ctx } from './context';
import * as environments from './environments';
import * as nodes from './nodes';
import * as projects from './projects';
import * as services from './services';

const hello = (memoryMb = 8192): AgentHello => ({
	protocol: 1,
	agentVersion: 'test',
	hostname: 'box',
	os: 'linux',
	arch: 'arm64',
	cpus: 4,
	memoryMb,
	docker: { version: '27.0.0' },
	features: ['volume-handover']
});

/** An install with its local node online, and a project; the seeded user signed up first. */
function setup() {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-nodes-')) };
	const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, local.id, hello());
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	return { ctx, local, project, env: env! };
}

/** Enrolls a machine through a join token, as its agent would. */
function enroll(ctx: Ctx, name: string, options: { memoryMb?: number; cordoned?: boolean } = {}) {
	const created = nodes.createJoinToken(
		ctx,
		{ name, cordoned: options.cordoned },
		'http://tramline.test'
	);
	const joined = join(ctx.db, created.token, hello(options.memoryMb));
	return ctx.db.select().from(node).where(eq(node.id, joined.nodeId)).get()!;
}

function addService(
	ctx: Ctx,
	projectId: string,
	envId: string,
	patch: ServiceConfigPatch = {},
	image = 'traefik/whoami'
) {
	const svc = services.create(ctx, { projectId, kind: 'image', source: { type: 'image', image } });
	services.stageConfig(ctx, svc.id, envId, { build: { scan: 'off' }, ...patch });
	return svc;
}

/** Deploys the environment's staged changes and returns where each service landed. */
function deployAll(ctx: Ctx, envId: string) {
	const created = changes.deploy(ctx, envId);
	reconcile(ctx.db, ctx.settings);
	return Object.fromEntries(
		created.map((d) => {
			const row = ctx.db.select().from(deployment).where(eq(deployment.id, d.id)).get()!;
			return [d.serviceId, row];
		})
	);
}

describe('install admins', () => {
	it('API tokens never manage nodes, even an admin’s', () => {
		const { ctx } = setup();
		const viaToken = { ...ctx, token: { id: 'tok_1', name: 'ci', scopes: ['deploy' as const] } };
		expect(() => nodes.createJoinToken(viaToken, { name: 'box' }, 'http://x')).toThrow(
			"Only this install's admins"
		);
	});

	it('signing up first, or later, grants nothing', () => {
		const { ctx } = setup();
		const later = seedCtx(ctx.db);
		expect(() => nodes.createJoinToken(later, { name: 'box' }, 'http://x')).toThrow(
			"Only this install's admins can add nodes"
		);
	});
});

describe('joining', () => {
	it('trades a join token for a node token once', () => {
		const { ctx } = setup();
		// without TRAMLINE_URL the command uses the address the admin is browsing
		ctx.settings = { ...ctx.settings, publicUrl: null };
		const created = nodes.createJoinToken(ctx, { name: 'hetzner-1' }, 'http://tramline.test/');
		expect(created.command).toBe(
			`curl -fsSL http://tramline.test/install.sh | sudo sh -s -- --url http://tramline.test --token ${created.token}`
		);
		expect(created.token).toMatch(/^tljoin_/);

		const joined = join(ctx.db, created.token, hello());
		expect(joined.name).toBe('hetzner-1');
		expect(joined.token).toMatch(/^tlnode_/);
		expect(authenticate(ctx.db, joined.token)?.id).toBe(joined.nodeId);
		// the join token is not a node token, and works only once
		expect(authenticate(ctx.db, created.token)).toBeUndefined();
		expect(() => join(ctx.db, created.token, hello())).toThrow('invalid or has expired');

		const listed = nodes.list(ctx).find((n) => n.name === 'hetzner-1')!;
		expect(listed).toMatchObject({ status: 'online', cpus: 4, memoryMb: 8192, cordoned: false });
	});

	it('refuses expired and unknown tokens, and names already taken', () => {
		const { ctx } = setup();
		const past = new Date(Date.now() - 2 * nodes.JOIN_TOKEN_TTL_MS);
		const old = nodes.createJoinToken(ctx, { name: 'old' }, 'http://x', past);
		expect(() => join(ctx.db, old.token, hello())).toThrow('invalid or has expired');
		expect(() => join(ctx.db, 'tljoin_nope', hello())).toThrow('invalid or has expired');

		expect(() => nodes.createJoinToken(ctx, { name: 'local' }, 'http://x')).toThrow(
			'already a node called local'
		);
		nodes.createJoinToken(ctx, { name: 'pending' }, 'http://x');
		expect(() => nodes.createJoinToken(ctx, { name: 'pending' }, 'http://x')).toThrow(
			'already a node called pending'
		);
		// an expired invitation frees its name
		nodes.createJoinToken(ctx, { name: 'old' }, 'http://x');
	});

	it('needs HTTPS to reach this install from a public address', () => {
		const { ctx } = setup();
		const exposed = { ...ctx, settings: { ...ctx.settings, publicUrl: 'http://203.0.113.5:3000' } };
		expect(() => nodes.createJoinToken(exposed, { name: 'far' }, 'http://x')).toThrow(
			'Nodes would reach this install at http://203.0.113.5:3000 over plain HTTP'
		);
		// nothing was made
		expect(() => nodes.createJoinToken(ctx, { name: 'far' }, 'http://x')).not.toThrow();
		const allowed = { ...exposed, settings: { ...exposed.settings, insecureHttp: true } };
		expect(nodes.createJoinToken(allowed, { name: 'far-2' }, 'http://x').command).toContain(
			'--url http://203.0.113.5:3000'
		);
	});

	it('can start cordoned', () => {
		const { ctx } = setup();
		expect(enroll(ctx, 'quiet', { cordoned: true }).cordoned).toBe(true);
	});
});

describe('replacing a node token', () => {
	const withMesh = (publicKey: string, memoryMb = 8192): AgentHello => ({
		...hello(memoryMb),
		mesh: { publicKey, endpoint: null }
	});

	it('stops the old token at once, and enrolls the machine again as the same node', () => {
		const { ctx } = setup();
		const created = nodes.createJoinToken(ctx, { name: 'box' }, 'http://x');
		const first = join(ctx.db, created.token, withMesh(`${'A'.repeat(43)}=`));
		const box = authenticate(ctx.db, first.token)!;

		const replaced = nodes.replaceToken(ctx, box.id, 'http://x');
		expect(replaced.join!.command).toMatch(
			new RegExp(
				`/install\\.sh \\| sudo sh -s -- --url \\S+ --token ${replaced.join!.token} --replace$`
			)
		);
		// the old token is refused from now on
		expect(authenticate(ctx.db, first.token)).toBeUndefined();

		// a second replacement makes the first one's token useless too
		const again = nodes.replaceToken(ctx, box.id, 'http://x');
		expect(() => join(ctx.db, replaced.join!.token, hello())).toThrow('invalid or has expired');

		// the reinstalled agent comes with a new WireGuard key and a bigger machine: believed
		const joined = join(ctx.db, again.join!.token, withMesh(`${'B'.repeat(43)}=`, 16384));
		expect(joined).toMatchObject({ nodeId: box.id, name: 'box' });
		expect(authenticate(ctx.db, joined.token)?.id).toBe(box.id);
		const after = ctx.db.select().from(node).where(eq(node.id, box.id)).get()!;
		expect(after).toMatchObject({
			meshPublicKey: `${'B'.repeat(43)}=`,
			meshAddress: box.meshAddress,
			capacity: { cpus: 4, memoryMb: 16384, gpus: 0 },
			unconfirmed: null
		});
		expect(nodes.list(ctx).filter((n) => n.name === 'box')).toHaveLength(1);
		// it works once
		expect(() => join(ctx.db, again.join!.token, hello())).toThrow('invalid or has expired');
	});

	it("writes the local node's new token where its agent reads it", () => {
		const { ctx, local } = setup();
		const file = path.join(ctx.settings.dataDir, 'local-agent.token');
		const before = readFileSync(file, 'utf8').trim();
		expect(nodes.replaceToken(ctx, local.id, 'http://x')).toEqual({ name: 'local', join: null });
		const after = readFileSync(file, 'utf8').trim();
		expect(after).not.toBe(before);
		expect(authenticate(ctx.db, before)).toBeUndefined();
		expect(authenticate(ctx.db, after)?.id).toBe(local.id);
	});

	it('needs HTTPS to reach this install from a public address, and keeps the old token if refused', () => {
		const { ctx } = setup();
		const created = nodes.createJoinToken(ctx, { name: 'box' }, 'http://x');
		const first = join(ctx.db, created.token, hello());
		const box = authenticate(ctx.db, first.token)!;
		const exposed = { ...ctx, settings: { ...ctx.settings, publicUrl: 'http://203.0.113.5:3000' } };
		expect(() => nodes.replaceToken(exposed, box.id, 'http://x')).toThrow(
			'Nodes would reach this install at http://203.0.113.5:3000 over plain HTTP'
		);
		expect(authenticate(ctx.db, first.token)?.id).toBe(box.id);
	});

	it('is for install admins, and goes with its node', () => {
		const { ctx } = setup();
		const box = enroll(ctx, 'box');
		const member = { ...ctx, userId: 'someone-else' };
		expect(() => nodes.replaceToken(member, box.id, 'http://x')).toThrow(
			"Only this install's admins can change nodes"
		);
		const replaced = nodes.replaceToken(ctx, box.id, 'http://x');
		ctx.db.delete(node).where(eq(node.id, box.id)).run();
		expect(() => join(ctx.db, replaced.join!.token, hello())).toThrow('invalid or has expired');
	});
});

describe('scheduling', () => {
	it('places new work on the least loaded node', () => {
		const { ctx, project, env, local } = setup();
		const a = addService(ctx, project.id, env.id, { deploy: { memoryMb: 1024 } });
		// alone, the local node takes it
		expect(deployAll(ctx, env.id)[a.id]!.nodeId).toBe(local.id);

		// another environment goes where there is the most room
		const big = enroll(ctx, 'big', { memoryMb: 16_384 });
		const staging = environments.create(ctx, { projectId: project.id, name: 'staging' });
		services.stageConfig(ctx, a.id, staging.id, {
			build: { scan: 'off' },
			deploy: { memoryMb: 1024 }
		});
		expect(deployAll(ctx, staging.id)[a.id]!.nodeId).toBe(big.id);
	});

	it('keeps an environment together, so its services find each other', () => {
		const { ctx, project, env } = setup();
		enroll(ctx, 'second');
		const a = addService(ctx, project.id, env.id);
		const first = deployAll(ctx, env.id)[a.id]!.nodeId;
		const b = addService(ctx, project.id, env.id);
		const c = addService(ctx, project.id, env.id);
		const placed = deployAll(ctx, env.id);
		expect(placed[b.id]!.nodeId).toBe(first);
		expect(placed[c.id]!.nodeId).toBe(first);
	});

	it('skips cordoned nodes, unless the service is pinned there', async () => {
		const { ctx, project, env, local } = setup();
		const quiet = enroll(ctx, 'quiet', { cordoned: true });
		const a = addService(ctx, project.id, env.id);
		const b = addService(ctx, project.id, env.id, { deploy: { node: quiet.id } });
		const placed = deployAll(ctx, env.id);
		expect(placed[a.id]!.nodeId).toBe(local.id);
		expect(placed[b.id]!.nodeId).toBe(quiet.id);

		await nodes.update(ctx, local.id, { cordoned: true });
		const c = addService(ctx, project.id, env.id);
		expect(deployAll(ctx, env.id)[c.id]).toMatchObject({
			status: 'queued',
			message: 'Waiting for a node: every online node is cordoned'
		});
	});

	it('waits for a pinned node, and says when it is gone', () => {
		const { ctx, project, env } = setup();
		const away = enroll(ctx, 'away');
		ctx.db
			.update(node)
			.set({ lastSeenAt: new Date(0) })
			.where(eq(node.id, away.id))
			.run();
		const a = addService(ctx, project.id, env.id, { deploy: { node: away.id } });
		const b = addService(ctx, project.id, env.id, { deploy: { node: 'node_gone' } });
		const placed = deployAll(ctx, env.id);
		expect(placed[a.id]!.message).toBe('Waiting for away, which this service is pinned to');
		expect(placed[b.id]!.message).toBe(
			'Pinned to a node that no longer exists. Choose another in Settings.'
		);
	});

	it('only places a memory limit where it fits', async () => {
		const { ctx, project, env, local } = setup();
		const small = enroll(ctx, 'small', { memoryMb: 1024 });
		const a = addService(ctx, project.id, env.id, { deploy: { memoryMb: 2048, node: null } });
		expect(deployAll(ctx, env.id)[a.id]!.nodeId).toBe(local.id);

		await nodes.update(ctx, local.id, { cordoned: true });
		const b = addService(ctx, project.id, env.id, { deploy: { memoryMb: 4096 } });
		expect(deployAll(ctx, env.id)[b.id]!.message).toBe(
			'Waiting for a node with 4096 MB of memory free'
		);
		expect(nodes.list(ctx).find((n) => n.id === small.id)!.allocatedMemoryMb).toBe(0);
		expect(nodes.list(ctx).find((n) => n.id === local.id)!.allocatedMemoryMb).toBe(2048);
	});

	it('runs a service with a volume where its data is, even when cordoned', async () => {
		const { ctx, project, env, local } = setup();
		const a = addService(ctx, project.id, env.id, { volume: { mountPath: '/data' } });
		expect(deployAll(ctx, env.id)[a.id]!.nodeId).toBe(local.id);

		enroll(ctx, 'second');
		await nodes.update(ctx, local.id, { cordoned: true });
		services.stageConfig(ctx, a.id, env.id, { deploy: { replicas: 1, startCommand: 'again' } });
		expect(deployAll(ctx, env.id)[a.id]!.nodeId).toBe(local.id);
	});

	it('builds again on a node that does not have the built image', () => {
		const { ctx, project, env, local } = setup();
		const svc = services.create(ctx, {
			projectId: project.id,
			kind: 'repo',
			source: {
				type: 'repo',
				repo: 'https://github.com/acme/app',
				branch: 'main',
				rootDirectory: '/'
			}
		});
		const [built] = changes.deploy(ctx, env.id);
		ctx.db
			.update(deployment)
			.set({ status: 'active', nodeId: local.id, image: 'tramline/app:abc', commit: 'abc' })
			.where(eq(deployment.id, built!.id))
			.run();

		const other = enroll(ctx, 'other');
		const result = nodes.drain(ctx, local.id);
		expect(result).toEqual({ moved: 1, kept: [] });
		reconcile(ctx.db, ctx.settings);
		const moved = ctx.db
			.select()
			.from(deployment)
			.where(eq(deployment.serviceId, svc.id))
			.all()
			.find((d) => d.id !== built!.id)!;
		expect(moved).toMatchObject({
			nodeId: other.id,
			status: 'building',
			image: null,
			commit: 'abc'
		});
	});
});

describe('builds and memory', () => {
	function addRepo(ctx: Ctx, projectId: string, envId: string, name: string) {
		const svc = services.create(ctx, {
			projectId,
			kind: 'repo',
			source: {
				type: 'repo',
				repo: `https://github.com/acme/${name}`,
				branch: 'main',
				rootDirectory: '/'
			}
		});
		services.stageConfig(ctx, svc.id, envId, { build: { scan: 'off' } });
		return svc;
	}

	/** A cordoned local node and a 2 GB one running a service that reserves `reservedMb`. */
	async function smallNode(reservedMb: number) {
		const fixture = setup();
		const { ctx, project, env, local } = fixture;
		await nodes.update(ctx, local.id, { cordoned: true });
		const small = enroll(ctx, 'small', { memoryMb: 2048 });
		const app = addService(ctx, project.id, env.id, { deploy: { memoryMb: reservedMb } });
		expect(deployAll(ctx, env.id)[app.id]!.nodeId).toBe(small.id);
		return { ...fixture, small };
	}

	it('gives a build what the node has left, and holds it there while it builds', async () => {
		const { ctx, project, env, small } = await smallNode(512);
		const api = addRepo(ctx, project.id, env.id, 'api');
		expect(deployAll(ctx, env.id)[api.id]).toMatchObject({ status: 'building', nodeId: small.id });
		// 2048 MB, less the system's 256 and the service's 512
		const desired = buildDesiredState(ctx.db, testSecrets, ctx.settings, small.id);
		expect(desired.builds).toEqual([expect.objectContaining({ memoryMb: 1280 })]);

		// the build's memory is spoken for: nothing that needs memory piles on, nor another build
		const cache = addService(ctx, project.id, env.id, { deploy: { memoryRequestMb: 300 } });
		expect(deployAll(ctx, env.id)[cache.id]!.message).toBe(
			'Waiting for a node with 300 MB of memory free'
		);
		const web = addRepo(ctx, project.id, env.id, 'web');
		expect(deployAll(ctx, env.id)[web.id]).toMatchObject({
			status: 'queued',
			message: "Waiting for the build on small to finish: there isn't memory there for another"
		});
	});

	it('waits to build where the services leave too little memory', async () => {
		const { ctx, project, env } = await smallNode(1200);
		const api = addRepo(ctx, project.id, env.id, 'api');
		expect(deployAll(ctx, env.id)[api.id]).toMatchObject({
			status: 'queued',
			message: 'Waiting for a node with 1024 MB of memory free to build this service'
		});
		// a roomier node takes it
		const big = enroll(ctx, 'big', { memoryMb: 16_384 });
		reconcile(ctx.db, ctx.settings);
		const row = ctx.db.select().from(deployment).where(eq(deployment.serviceId, api.id)).get()!;
		expect(row).toMatchObject({ status: 'building', nodeId: big.id });
		expect(buildDesiredState(ctx.db, testSecrets, ctx.settings, big.id).builds).toEqual([
			expect.objectContaining({ memoryMb: 4096 })
		]);
	});
});

describe('requests and spreading', () => {
	it('packs by CPU and memory requests, with a limit standing in for a missing request', async () => {
		const { ctx, project, env, local } = setup();
		await nodes.update(ctx, local.id, { cordoned: true });
		const box = enroll(ctx, 'box', { memoryMb: 4096 });
		const a = addService(ctx, project.id, env.id, {
			deploy: { cpuRequest: 3, memoryRequestMb: 1024, memoryMb: 3072 }
		});
		expect(deployAll(ctx, env.id)[a.id]!.nodeId).toBe(box.id);
		expect(nodes.list(ctx).find((n) => n.id === box.id)).toMatchObject({
			allocatedCpus: 3,
			allocatedMemoryMb: 1024
		});

		// the box has 4 CPUs, 3 of them reserved
		const b = addService(ctx, project.id, env.id, { deploy: { cpuRequest: 1.5 } });
		expect(deployAll(ctx, env.id)[b.id]!.message).toBe('Waiting for a node with 1.5 CPU free');
		// with no request, the limit is what's reserved
		const c = addService(ctx, project.id, env.id, { deploy: { memoryMb: 3500 } });
		expect(deployAll(ctx, env.id)[c.id]!.message).toBe(
			'Waiting for a node with 3500 MB of memory free'
		);
		const d = addService(ctx, project.id, env.id, { deploy: { cpuRequest: 1, memoryMb: 3000 } });
		expect(deployAll(ctx, env.id)[d.id]!.nodeId).toBe(box.id);
	});

	it("spreads a registry image's replicas over nodes, each running only its own", () => {
		const { ctx, project, env, local } = setup();
		const other = enroll(ctx, 'other');
		const web = addService(ctx, project.id, env.id, {
			deploy: { replicas: 3, memoryRequestMb: 512 },
			networking: { port: 80 }
		});
		const dep = deployAll(ctx, env.id)[web.id]!;
		expect(dep.nodeId).toBe(local.id);
		expect(dep.replicaNodes).toEqual([local.id, other.id, local.id]);
		const replicas = (nodeId: string) =>
			buildDesiredState(ctx.db, testSecrets, ctx.settings, nodeId).containers.map((c) => c.replica);
		expect(replicas(local.id)).toEqual([0, 2]);
		expect(replicas(other.id)).toEqual([1]);
		const listed = nodes.list(ctx);
		expect(listed.find((n) => n.id === local.id)).toMatchObject({
			allocatedMemoryMb: 1024,
			deployments: 1
		});
		expect(listed.find((n) => n.id === other.id)).toMatchObject({
			allocatedMemoryMb: 512,
			deployments: 1
		});

		// each node reports only its own replicas; a claim about another node's is ignored
		const report = (nodeId: string, ...replicas: number[]) =>
			recordReport(ctx.db, nodeId, {
				revision: null,
				containers: replicas.map((replica) => ({
					name: `tl-${dep.id}-${replica}`,
					deploymentId: dep.id,
					replica,
					state: 'running' as const,
					healthy: null,
					exitCode: null,
					restartCount: 0,
					error: null,
					startedAt: new Date(0).toISOString()
				}))
			});
		report(local.id, 0, 2);
		report(other.id, 1, 2);
		expect(
			ctx.db
				.select()
				.from(container)
				.all()
				.map((c) => [c.nodeId, c.replica])
				.sort()
		).toEqual(
			[
				[local.id, 0],
				[local.id, 2],
				[other.id, 1]
			].sort()
		);
		reconcile(ctx.db, ctx.settings);
		expect(ctx.db.select().from(deployment).where(eq(deployment.id, dep.id)).get()).toMatchObject({
			status: 'active'
		});

		// draining one node moves the whole deployment onto the rest
		expect(nodes.drain(ctx, other.id)).toEqual({ moved: 1, kept: [] });
		reconcile(ctx.db, ctx.settings);
		const moved = ctx.db
			.select()
			.from(deployment)
			.where(eq(deployment.serviceId, web.id))
			.all()
			.find((d) => d.id !== dep.id)!;
		expect(moved).toMatchObject({ nodeId: local.id, replicaNodes: null });
	});

	it('keeps replicas together when a build, a volume or a pin ties them to one node', async () => {
		const { ctx, project, env, local } = setup();
		const other = enroll(ctx, 'other');
		const pinned = addService(ctx, project.id, env.id, {
			deploy: { replicas: 2, node: other.id }
		});
		const repo = services.create(ctx, {
			projectId: project.id,
			kind: 'repo',
			source: {
				type: 'repo',
				repo: 'https://github.com/acme/app',
				branch: 'main',
				rootDirectory: '/'
			}
		});
		services.stageConfig(ctx, repo.id, env.id, { deploy: { replicas: 2 } });
		const placed = deployAll(ctx, env.id);
		expect(placed[pinned.id]).toMatchObject({ nodeId: other.id, replicaNodes: null });
		expect(placed[repo.id]!.replicaNodes).toBeNull();
		// one node is no reason to record a spread
		await nodes.update(ctx, other.id, { cordoned: true });
		const solo = addService(ctx, project.id, env.id, { deploy: { replicas: 2 } });
		expect(deployAll(ctx, env.id)[solo.id]).toMatchObject({ nodeId: local.id, replicaNodes: null });
	});

	it('waits until every replica has room', async () => {
		const { ctx, project, env, local } = setup();
		await nodes.update(ctx, local.id, { cordoned: true });
		enroll(ctx, 'a', { memoryMb: 1024 });
		enroll(ctx, 'b', { memoryMb: 1024 });
		const web = addService(ctx, project.id, env.id, {
			deploy: { replicas: 3, memoryRequestMb: 768 }
		});
		expect(deployAll(ctx, env.id)[web.id]).toMatchObject({
			status: 'queued',
			message: 'Waiting for room for 3 replicas with 768 MB of memory each'
		});
	});
});

describe('draining and removing', () => {
	it('moves stateless deployments and keeps those with data or a pin', async () => {
		const { ctx, project, env, local } = setup();
		const web = addService(ctx, project.id, env.id);
		const db = addService(ctx, project.id, env.id, { volume: { mountPath: '/data' } });
		const pinned = addService(ctx, project.id, env.id, { deploy: { node: local.id } });
		const placed = deployAll(ctx, env.id);
		for (const dep of Object.values(placed)) {
			ctx.db.update(deployment).set({ status: 'active' }).where(eq(deployment.id, dep.id)).run();
		}
		const other = enroll(ctx, 'other');

		const result = nodes.drain(ctx, local.id);
		expect(result.moved).toBe(1);
		expect(result.kept.map((k) => k.service).sort()).toEqual([db.name, pinned.name].sort());
		expect(nodes.list(ctx).find((n) => n.id === local.id)).toMatchObject({
			cordoned: true,
			draining: true
		});

		reconcile(ctx.db, ctx.settings);
		const copies = ctx.db.select().from(deployment).where(eq(deployment.serviceId, web.id)).all();
		expect(copies).toHaveLength(2);
		expect(copies.find((d) => d.id !== placed[web.id]!.id)!.nodeId).toBe(other.id);

		// uncordoning ends the drain
		expect(await nodes.update(ctx, local.id, { cordoned: false })).toMatchObject({
			cordoned: false,
			draining: false
		});
	});

	it('removes an empty node and revokes its token, but not one still in use', async () => {
		const { ctx, project, env, local } = setup();
		const created = nodes.createJoinToken(ctx, { name: 'spare' }, 'http://x');
		const joined = join(ctx.db, created.token, hello());

		await expect(nodes.remove(ctx, local.id)).rejects.toThrow('Cordon it instead');
		const a = addService(ctx, project.id, env.id, { deploy: { node: joined.nodeId } });
		deployAll(ctx, env.id);
		await expect(nodes.remove(ctx, joined.nodeId)).rejects.toThrow(
			'still runs 1 deployment. Drain it'
		);

		ctx.db
			.update(deployment)
			.set({ status: 'removed' })
			.where(eq(deployment.serviceId, a.id))
			.run();
		await nodes.remove(ctx, joined.nodeId);
		expect(authenticate(ctx.db, joined.token)).toBeUndefined();
		expect(nodes.list(ctx).map((n) => n.name)).toEqual(['local']);
	});

	it('places nothing on a node while its machine is being destroyed', async () => {
		const { ctx, project, env } = setup();
		const box = enroll(ctx, 'box');
		const pinned = addService(ctx, project.id, env.id, { deploy: { node: box.id } });
		await whileLeaving(box.id, async () => {
			const placed = deployAll(ctx, env.id);
			expect(placed[pinned.id]).toMatchObject({ nodeId: null, status: 'queued' });
			await expect(nodes.remove(ctx, box.id)).rejects.toThrow('box is already being removed');
		});
		reconcile(ctx.db, ctx.settings);
		const row = ctx.db.select().from(deployment).where(eq(deployment.serviceId, pinned.id)).get();
		expect(row!.nodeId).toBe(box.id);
	});

	it('will not remove a node a service is moving to', async () => {
		const { ctx, local } = setup();
		const box = enroll(ctx, 'box');
		ctx.db
			.insert(serviceMove)
			.values({
				id: 'mov_1',
				serviceName: 'Postgres',
				environmentName: 'production',
				fromNodeId: local.id,
				toNodeId: box.id,
				fromNodeName: 'local',
				toNodeName: 'box',
				kind: 'data',
				status: 'copying'
			})
			.run();
		await expect(nodes.remove(ctx, box.id)).rejects.toThrow('Postgres is moving to box');
	});

	it('will not remove a node holding a service’s data', async () => {
		const { ctx, project, env } = setup();
		const box = enroll(ctx, 'box');
		const a = addService(ctx, project.id, env.id, {
			volume: { mountPath: '/data' },
			deploy: { node: box.id }
		});
		deployAll(ctx, env.id);
		ctx.db
			.update(deployment)
			.set({ status: 'removed' })
			.where(eq(deployment.serviceId, a.id))
			.run();
		await expect(nodes.remove(ctx, box.id)).rejects.toThrow(`holds the data of ${a.name}`);
	});
});

describe('reports', () => {
	it('count only for deployments placed on the reporting node', () => {
		const { ctx, project, env, local } = setup();
		const other = enroll(ctx, 'other');
		const svc = services.create(ctx, {
			projectId: project.id,
			kind: 'repo',
			source: {
				type: 'repo',
				repo: 'https://github.com/acme/app',
				branch: 'main',
				rootDirectory: '/'
			}
		});
		const [dep] = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		const row = () => ctx.db.select().from(deployment).where(eq(deployment.id, dep!.id)).get()!;
		expect(row()).toMatchObject({ status: 'building' });
		const honest = row().nodeId!;
		const thief = honest === local.id ? other.id : local.id;

		// another node claims the build succeeded with an image of its choosing
		recordReport(ctx.db, thief, {
			revision: null,
			containers: [],
			builds: [
				{
					deploymentId: dep!.id,
					state: 'succeeded',
					image: 'attacker/image',
					commit: 'c'.repeat(40),
					error: null
				}
			]
		});
		reconcile(ctx.db, ctx.settings);
		expect(row()).toMatchObject({ status: 'building', image: null });

		recordReport(ctx.db, honest, {
			revision: null,
			containers: [],
			builds: [
				{
					deploymentId: dep!.id,
					state: 'succeeded',
					image: 'sha256:real',
					commit: 'c'.repeat(40),
					error: null
				}
			]
		});
		reconcile(ctx.db, ctx.settings);
		expect(row()).toMatchObject({ status: 'deploying', image: 'sha256:real' });
		expect(svc.id).toBe(row().serviceId);
	});
});

describe('agent updates', () => {
	const image = {
		reference: 'ghcr.io/jtcorrin/tramline-agent:latest',
		id: 'sha256:' + 'ab'.repeat(32)
	};
	const updatable = () => ({ ...hello(), features: ['self-update'], image });
	const report = (agentUpdate: {
		id: string;
		state: 'running' | 'succeeded' | 'failed';
		detail?: string;
		error?: string;
	}) => ({
		containers: [],
		revision: null,
		agentUpdate: { size: null, detail: null, error: null, ...agentUpdate }
	});

	it('asks the agent to update itself, once, and records how it went', () => {
		const { ctx } = setup();
		const box = enroll(ctx, 'box');
		recordHello(ctx.db, box.id, updatable());
		recordReport(ctx.db, box.id, { containers: [], revision: null });
		const summary = () => nodes.list(ctx).find((n) => n.id === box.id)!;
		expect(summary().agent).toEqual({
			version: 'test',
			image: 'abababababab',
			canUpdate: true,
			update: null
		});

		nodes.updateAgent(ctx, box.id);
		const desired = () => buildDesiredState(ctx.db, testSecrets, ctx.settings, box.id).agentUpdate;
		const id = desired()!.id;
		expect(summary().agent.update).toMatchObject({ state: 'requested', finishedAt: null });
		// asking again while it runs changes nothing
		nodes.updateAgent(ctx, box.id);
		expect(desired()!.id).toBe(id);

		// a report about some other update is ignored
		recordReport(ctx.db, box.id, report({ id: 'aup_other', state: 'failed', error: 'no' }));
		expect(summary().agent.update?.state).toBe('requested');

		recordReport(
			ctx.db,
			box.id,
			report({ id, state: 'running', detail: 'Restarting on 222222222222' })
		);
		expect(summary().agent.update).toMatchObject({
			state: 'running',
			detail: 'Restarting on 222222222222'
		});
		recordReport(ctx.db, box.id, report({ id, state: 'succeeded', detail: 'Updated from 1 to 2' }));
		expect(summary().agent.update).toMatchObject({
			state: 'succeeded',
			detail: 'Updated from 1 to 2'
		});
		expect(summary().agent.update?.finishedAt).not.toBeNull();
		expect(desired()).toBeNull();

		// a finished update can be followed by another
		nodes.updateAgent(ctx, box.id);
		expect(desired()!.id).not.toBe(id);
	});

	it('gives up on an update the agent never finishes', () => {
		const { ctx } = setup();
		const box = enroll(ctx, 'box');
		recordHello(ctx.db, box.id, updatable());
		recordReport(ctx.db, box.id, { containers: [], revision: null });
		nodes.updateAgent(ctx, box.id);
		const row = ctx.db.select().from(node).where(eq(node.id, box.id)).get()!;
		const requestedAt = new Date(Date.now() - 16 * 60_000).toISOString();
		ctx.db
			.update(node)
			.set({ agentUpdate: { ...row.agentUpdate!, requestedAt } })
			.where(eq(node.id, box.id))
			.run();
		expect(nodes.list(ctx).find((n) => n.id === box.id)!.agent.update).toMatchObject({
			state: 'failed',
			error: "The agent didn't finish updating within 15 minutes"
		});
		expect(buildDesiredState(ctx.db, testSecrets, ctx.settings, box.id).agentUpdate).toBeNull();
	});

	it('refuses agents that predate it, offline nodes, and people who are not admins', () => {
		const { ctx } = setup();
		const box = enroll(ctx, 'box');
		recordReport(ctx.db, box.id, { containers: [], revision: null });
		expect(nodes.list(ctx).find((n) => n.id === box.id)!.agent.canUpdate).toBe(false);
		expect(() => nodes.updateAgent(ctx, box.id)).toThrow(/install\.sh --update/);

		recordHello(ctx.db, box.id, updatable());
		ctx.db
			.update(node)
			.set({ lastSeenAt: new Date(Date.now() - 60 * 60_000) })
			.where(eq(node.id, box.id))
			.run();
		expect(() => nodes.updateAgent(ctx, box.id)).toThrow(/offline/);

		expect(() => nodes.updateAgent({ ...ctx, userId: 'usr_someone_else' }, box.id)).toThrow();
	});
});

describe('who sees what of the nodes', () => {
	it('keeps addresses and errors for install admins and their admin tokens', () => {
		const ctx = seedCtx();
		const { node: row } = ensureLocalNode(ctx.db, mkdtempSync(path.join(tmpdir(), 'tl-vis-')));
		ctx.db
			.update(node)
			.set({ error: 'cannot reach 10.0.0.5', meshAddress: '10.231.0.1' })
			.where(eq(node.id, row.id))
			.run();
		expect(nodes.visible(ctx)[0]).toMatchObject({
			name: 'local',
			hostname: null,
			mesh: null,
			error: "An install admin can see what's wrong with it"
		});
		grantInstallAdmin(ctx);
		const full = { error: 'cannot reach 10.0.0.5', mesh: { address: '10.231.0.1' } };
		expect(nodes.visible(ctx)[0]).toMatchObject(full);
		const withToken = (scopes: string[]) =>
			nodes.visible({ ...ctx, token: { id: 't', name: 't', scopes } } as never)[0];
		expect(withToken(['admin'])).toMatchObject(full);
		expect(withToken(['read'])).toMatchObject({ mesh: null });
	});
});
