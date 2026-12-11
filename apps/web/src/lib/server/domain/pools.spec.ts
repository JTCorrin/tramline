import { AdapterError, fakeAdapter, FAKE_TOKEN, type NodeSpec } from '@tramline/adapter-sdk';
import type { AgentHello, ServiceConfigPatch } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { registerAdapter } from '../adapters/registry';
import { deployment, joinToken, node } from '../db/schema';
import { buildDesiredState } from '../nodes/desired';
import { reconcile } from '../nodes/reconciler';
import { noticeSpot } from '../nodes/spot-notice';
import { containerName } from '../nodes/names';
import { ensureLocalNode, join, recordHello, recordReport } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as adapters from './adapters';
import * as changes from './changes';
import type { Ctx } from './context';
import * as environments from './environments';
import * as nodes from './nodes';
import * as pools from './pools';
import * as projects from './projects';
import * as services from './services';

// one adapter on the registry, under its own id; each test sees its machines through `fake`
let fake = fakeAdapter();
let created: NodeSpec[] = [];
let failCreate: string | null = null;
type Creds = Parameters<typeof fake.adapter.validate>[0];
registerAdapter({
	...fake.adapter,
	meta: { ...fake.adapter.meta, id: 'fake-pools' },
	// its spot machines hear they're going the way AWS's do
	capabilities: { ...fake.adapter.capabilities, spotNotice: 'aws-imds' },
	listOffers: (creds: Creds, region: string) => fake.adapter.listOffers(creds, region),
	listNodes: (creds: Creds) => fake.adapter.listNodes(creds),
	getNode: (creds: Creds, id: string) => fake.adapter.getNode(creds, id),
	createNode: (creds: Creds, spec: NodeSpec) => {
		if (failCreate) throw new AdapterError(failCreate);
		return fake.adapter.createNode(creds, spec);
	},
	destroyNode: (creds: Creds, id: string) => fake.adapter.destroyNode(creds, id)
} as never);

const size = (
	id: string,
	vcpus: number,
	memoryMb: number,
	hourly: number,
	spot: number | null
) => ({
	id,
	name: id[0]!.toUpperCase() + id.slice(1),
	vcpus,
	memoryMb,
	diskGb: 80,
	arch: 'amd64' as const,
	gpu: null,
	hourly,
	spotHourly: spot,
	egressPerGb: 0.01
});

beforeEach(() => {
	fake = fakeAdapter({
		onCreate: (spec) => created.push(spec),
		extraOffers: [size('large', 8, 16_384, 0.04, 0.016), size('steady', 4, 8192, 0.02, null)]
	});
	created = [];
	failCreate = null;
});

const hello = (memoryMb: number): AgentHello => ({
	protocol: 1,
	agentVersion: 'test',
	hostname: 'vm',
	os: 'linux',
	arch: 'amd64',
	cpus: 2,
	memoryMb,
	docker: { version: '27.0.0' }
});

/** An install whose only node, `local`, is too small for what the tests deploy. */
function setup() {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-pools-')) };
	const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, local.id, hello(1024));
	recordReport(ctx.db, local.id, { containers: [], revision: null });
	const account = adapters.createAccount(ctx, {
		adapter: 'fake-pools',
		name: 'Lab',
		credentials: { apiToken: FAKE_TOKEN, project: 'lab' }
	});
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	return { ctx, account, project, env: env!, local };
}

const createPool = (
	ctx: Ctx,
	account: string,
	options: Partial<Parameters<typeof pools.create>[1]> = {}
) =>
	pools.create(
		ctx,
		{ name: 'web', account, region: 'fake-1', offer: 'small', maxNodes: 2, ...options },
		'http://tramline.test'
	);

function deploy(ctx: Ctx, projectId: string, envId: string, patch: ServiceConfigPatch = {}) {
	const svc = services.create(ctx, {
		projectId,
		kind: 'image',
		source: { type: 'image', image: 'traefik/whoami' }
	});
	services.stageConfig(ctx, svc.id, envId, {
		build: { scan: 'off' },
		deploy: { memoryMb: 2048 },
		...patch
	});
	// a new service is staged in every environment; this deploys only `envId`'s changes
	const dep = changes.deploy(ctx, envId).find((d) => d.serviceId === svc.id);
	reconcile(ctx.db, ctx.settings);
	return {
		svc,
		row: () => ctx.db.select().from(deployment).where(eq(deployment.id, dep!.id)).get()!
	};
}

/** The machine the adapter created enrolls, as its agent would. */
function enroll(ctx: Ctx, spec: NodeSpec) {
	const joined = join(ctx.db, spec.install.token, hello(4096));
	recordReport(ctx.db, joined.nodeId, { containers: [], revision: null });
	return ctx.db.select().from(node).where(eq(node.id, joined.nodeId)).get()!;
}

const later = (seconds: number) => Date.now() + seconds * 1000;
const scale = (ctx: Ctx, at: number) => pools.autoscale(ctx.db, testSecrets, ctx.settings, at);

describe('node pools', () => {
	it('adds a machine for work that has nowhere to go, and removes it once idle', async () => {
		const { ctx, account, project, env } = setup();
		const pool = await createPool(ctx, account.id);
		expect(pool).toMatchObject({
			offer: { vcpus: 2, memoryMb: 4096, hourly: 0.01 },
			monthly: { now: 0, max: 14.6 },
			nodes: [],
			provisioning: 0
		});

		const { svc, row } = deploy(ctx, project.id, env.id);
		expect(row()).toMatchObject({
			status: 'queued',
			message: 'Waiting for a node with 2048 MB of memory free'
		});

		// not before the scheduler has had its go
		await scale(ctx, Date.now());
		expect(created).toHaveLength(0);

		await scale(ctx, later(20));
		expect(created).toHaveLength(1);
		expect(created[0]).toMatchObject({
			region: 'fake-1',
			offer: 'small',
			name: expect.stringMatching(/^web-[0-9a-f]{4}$/)
		});
		expect(pools.list(ctx)[0]).toMatchObject({
			provisioning: 1,
			activity: `Adding ${created[0]!.name} for 1 waiting deployment`
		});

		// one at a time: nothing more while that one enrolls
		await scale(ctx, later(40));
		expect(created).toHaveLength(1);

		const machine = enroll(ctx, created[0]!);
		expect(machine.poolId).toBe(pool.id);
		reconcile(ctx.db, ctx.settings);
		expect(row()).toMatchObject({ status: 'deploying', nodeId: machine.id });
		await scale(ctx, later(60));
		expect(created).toHaveLength(1);

		services.remove(ctx, svc.id);
		reconcile(ctx.db, ctx.settings);
		await scale(ctx, later(120));
		expect(pools.list(ctx)[0]!.nodes[0]!.idleSince).not.toBeNull();
		// not idle long enough yet
		await scale(ctx, later(120 + 14 * 60));
		expect(fake.machines.size).toBe(1);
		await scale(ctx, later(120 + 16 * 60));
		expect(fake.machines.size).toBe(0);
		expect(ctx.db.select().from(node).where(eq(node.id, machine.id)).get()).toBeUndefined();
		expect(pools.list(ctx)[0]).toMatchObject({
			nodes: [],
			activity: `Removed ${machine.name}, which was idle`
		});
	});

	it('keeps its minimum, and never grows past its maximum or spend cap', async () => {
		const { ctx, account, project, env } = setup();
		await createPool(ctx, account.id, { minNodes: 1, maxNodes: 1 });
		await scale(ctx, later(1));
		expect(created).toHaveLength(1);
		enroll(ctx, created[0]!);
		// idle for days, it stays: it's the minimum
		await scale(ctx, later(3 * 24 * 3600));
		expect(fake.machines.size).toBe(1);

		// full: the one machine has room for one 3000 MB service, and the maximum is 1
		deploy(ctx, project.id, env.id, { deploy: { memoryMb: 3000 } });
		const second = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 3000 } });
		reconcile(ctx.db, ctx.settings);
		expect(second.row().status).toBe('queued');
		await scale(ctx, later(3 * 24 * 3600 + 60));
		expect(created).toHaveLength(1);

		// $5 a month doesn't cover one machine at $0.01 an hour
		const capped = await pools.create(
			ctx,
			{ name: 'capped', account: account.id, region: 'fake-1', offer: 'small', monthlyCap: 5 },
			'http://tramline.test'
		);
		await scale(ctx, later(3 * 24 * 3600 + 120));
		expect(created).toHaveLength(1);
		await pools.update(ctx, capped.id, { monthlyCap: 10 });
		await scale(ctx, later(3 * 24 * 3600 + 180));
		expect(created.map((c) => c.name)).toEqual([
			expect.stringMatching(/^web-/),
			expect.stringMatching(/^capped-/)
		]);
	});

	it('waits for work that is only waiting for the services it starts after', async () => {
		const { ctx, account, project, env, local } = setup();
		await createPool(ctx, account.id);
		// the database fits on the local node, where it's placed but not online yet
		const db = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 256 } });
		expect(db.row().nodeId).toBe(local.id);
		const api = deploy(ctx, project.id, env.id, {
			deploy: { memoryMb: 2048, dependsOn: [db.svc.name] }
		});
		expect(api.row().message).toBe(
			`Waiting for ${db.svc.name} to be online, which it starts after`
		);
		await scale(ctx, later(30));
		expect(created).toHaveLength(0);

		// once it's online, the api really needs room, which only a new machine has
		recordReport(ctx.db, local.id, {
			revision: null,
			containers: [
				{
					name: containerName(db.row().id, 0),
					deploymentId: db.row().id,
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
		expect(db.row().status).toBe('active');
		reconcile(ctx.db, ctx.settings);
		expect(api.row().message).toBe('Waiting for a node with 2048 MB of memory free');
		await scale(ctx, later(60));
		expect(created).toHaveLength(1);
	});

	it("only grows for work that fits its size, isn't tied to another node, and is in its environment", async () => {
		const { ctx, account, project, env } = setup();
		const staging = environments.create(ctx, { projectId: project.id, name: 'staging' });
		const pool = await createPool(ctx, account.id, { environmentId: staging.id });
		expect(pool.environment).toMatchObject({ name: 'staging', project: 'Shop' });

		// too big for a 4 GB machine
		deploy(ctx, project.id, staging.id, { deploy: { memoryMb: 8192 } });
		// another environment
		const prod = deploy(ctx, project.id, env.id);
		await scale(ctx, later(20));
		expect(created).toHaveLength(0);

		const fits = deploy(ctx, project.id, staging.id);
		await scale(ctx, later(40));
		expect(created).toHaveLength(1);
		const machine = enroll(ctx, created[0]!);
		reconcile(ctx.db, ctx.settings);
		expect(fits.row().nodeId).toBe(machine.id);
		// production's service can't use staging's machine, though it has room
		expect(prod.row()).toMatchObject({
			status: 'queued',
			message: 'Waiting for a node with 2048 MB of memory free'
		});
	});

	it('backs off after a provider error, and destroys machines that never enroll', async () => {
		const { ctx, account, project, env } = setup();
		await createPool(ctx, account.id);
		deploy(ctx, project.id, env.id);
		failCreate = 'Quota exceeded';
		await scale(ctx, later(20));
		expect(pools.list(ctx)[0]).toMatchObject({ error: 'Lab: Quota exceeded' });
		failCreate = null;
		await scale(ctx, later(60));
		expect(created).toHaveLength(0);
		await scale(ctx, later(20 + 6 * 60));
		expect(created).toHaveLength(1);

		// an hour on, it never enrolled
		await scale(ctx, later(20 + 6 * 60 + 3601));
		expect(fake.machines.size).toBe(0);
		expect(pools.list(ctx)[0]!.error).toMatch(/didn't enroll within an hour/);
	});

	it('removing it drains its machines, then destroys them, and refuses while one holds data', async () => {
		const { ctx, account, project, env, local } = setup();
		const pool = await createPool(ctx, account.id);
		const { row } = deploy(ctx, project.id, env.id);
		await scale(ctx, later(20));
		const machine = enroll(ctx, created[0]!);
		reconcile(ctx.db, ctx.settings);
		expect(row().nodeId).toBe(machine.id);
		// room for it elsewhere once it moves
		recordHello(ctx.db, local.id, hello(8192));

		const removing = await pools.remove(ctx, pool.id);
		expect(removing).toMatchObject({ removing: true, maxNodes: 0 });
		expect(fake.machines.size).toBe(1);
		// the moved copy runs on local; the old deployment stops
		ctx.db.update(deployment).set({ status: 'removed' }).where(eq(deployment.id, row().id)).run();
		await scale(ctx, later(40));
		expect(fake.machines.size).toBe(0);
		expect(pools.list(ctx)).toEqual([]);

		const kept = await createPool(ctx, account.id, { name: 'db' });
		recordHello(ctx.db, local.id, hello(1024));
		deploy(ctx, project.id, env.id, { volume: { mountPath: '/data' } });
		await scale(ctx, later(60));
		const holder = enroll(ctx, created[1]!);
		reconcile(ctx.db, ctx.settings);
		expect(holder.poolId).toBe(kept.id);
		await expect(pools.remove(ctx, kept.id)).rejects.toThrow(/holds a service's data/);
		expect(fake.machines.size).toBe(1);
	});

	it('is for install admins, and checks the offer and limits', async () => {
		const { ctx, account } = setup();
		const outsider = seedCtx(ctx.db);
		expect(() => pools.list(outsider)).toThrow("Only this install's admins");
		await expect(createPool(ctx, account.id, { offer: 'huge' })).rejects.toThrow("isn't offered");
		await expect(createPool(ctx, account.id, { minNodes: 3, maxNodes: 1 })).rejects.toThrow();
		const pool = await createPool(ctx, account.id);
		await expect(createPool(ctx, account.id)).rejects.toThrow('already a node pool called web');
		await expect(pools.update(ctx, pool.id, { minNodes: 5 })).rejects.toThrow('minimum is more');
		expect(() => adapters.removeAccount(ctx, account.id)).toThrow('node pool web uses Lab');
	});
});

describe('spot pools', () => {
	it('makes spot machines at the spot price, for work that allows spot', async () => {
		const { ctx, account, project, env } = setup();
		const pool = await createPool(ctx, account.id, { spot: true });
		expect(pool).toMatchObject({ spot: true, offer: { hourly: 0.004 }, monthly: { max: 5.84 } });

		// a service that doesn't allow spot gets no machine
		const plain = deploy(ctx, project.id, env.id);
		await scale(ctx, later(20));
		expect(created).toHaveLength(0);

		// a stateful one doesn't either, even if it says it may
		deploy(ctx, project.id, env.id, {
			deploy: { memoryMb: 2048, spot: true },
			volume: { mountPath: '/data' }
		});
		await scale(ctx, later(40));
		expect(created).toHaveLength(0);

		const ok = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 2048, spot: true } });
		await scale(ctx, later(60));
		expect(created).toHaveLength(1);
		expect(created[0]!.spot).toBe(true);
		const machine = enroll(ctx, created[0]!);
		expect(machine).toMatchObject({ spot: true, poolId: pool.id });
		reconcile(ctx.db, ctx.settings);
		expect(ok.row().nodeId).toBe(machine.id);
		// the spot machine has room, but the plain service won't run there
		expect(plain.row()).toMatchObject({ status: 'queued', nodeId: null });
		// small enough for the local node too, work that allows spot goes to the spot machine first
		const small = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 512, spot: true } });
		expect(small.row().nodeId).toBe(machine.id);
		// and what doesn't allow spot stays off it
		const local = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 512 } });
		expect(local.row().nodeId).not.toBe(machine.id);
		expect(local.row().nodeId).not.toBeNull();
		expect(nodes.list(ctx).find((n) => n.id === machine.id)).toMatchObject({
			spot: true,
			reclaimedAt: null,
			cost: { monthly: 2.92, source: 'provider' }
		});
	});

	it('moves work off a spot machine its provider took back, and replaces it', async () => {
		const { ctx, account, project, env } = setup();
		const pool = await createPool(ctx, account.id, { spot: true, maxNodes: 1 });
		const { svc, row } = deploy(ctx, project.id, env.id, {
			deploy: { memoryMb: 2048, spot: true }
		});
		await scale(ctx, later(20));
		const machine = enroll(ctx, created[0]!);
		reconcile(ctx.db, ctx.settings);
		const first = row();
		expect(first.nodeId).toBe(machine.id);

		// offline, but still there: maybe just unreachable, so it stays
		await scale(ctx, machine.lastSeenAt!.getTime() + pools.RECLAIM_CHECK_MS + 1000);
		expect(nodes.list(ctx).find((n) => n.id === machine.id)!.reclaimedAt).toBeNull();

		// the provider takes it back
		fake.machines.clear();
		const at = machine.lastSeenAt!.getTime() + pools.RECLAIM_CHECK_MS + 60_000;
		await scale(ctx, at);
		const reclaimed = nodes.list(ctx).find((n) => n.id === machine.id)!;
		expect(reclaimed).toMatchObject({
			reclaimedAt: new Date(at).toISOString(),
			cordoned: true,
			cost: { monthly: 0 }
		});
		// the pool no longer counts it, so in the same pass it grows a replacement, within its maximum of 1
		expect(pools.list(ctx)[0]).toMatchObject({
			nodes: [],
			provisioning: 1,
			activity: expect.stringMatching(/^Adding web-[0-9a-f]{4} for 1 waiting deployment$/)
		});
		expect(created).toHaveLength(2);
		expect(created[1]!.spot).toBe(true);
		const moved = ctx.db
			.select()
			.from(deployment)
			.where(eq(deployment.serviceId, svc.id))
			.all()
			.find((d) => d.id !== first.id)!;
		expect(moved.status).toBe('queued');

		// once nothing is left on it, the node goes
		services.remove(ctx, svc.id);
		reconcile(ctx.db, ctx.settings);
		await scale(ctx, at + 60_000);
		expect(ctx.db.select().from(node).where(eq(node.id, machine.id)).get()).toBeUndefined();
		expect(pools.list(ctx)[0]!.id).toBe(pool.id);
	});

	it("doesn't take a spot machine that's restarting for one its provider took back", async () => {
		const { ctx, account, project, env } = setup();
		await createPool(ctx, account.id, { spot: true, maxNodes: 1 });
		deploy(ctx, project.id, env.id, { deploy: { memoryMb: 2048, spot: true } });
		await scale(ctx, later(20));
		const machine = enroll(ctx, created[0]!);
		const at = machine.lastSeenAt!.getTime() + pools.RECLAIM_CHECK_MS + 60_000;
		ctx.db
			.update(node)
			.set({
				machineAction: {
					kind: 'restart',
					state: 'waiting',
					error: null,
					requestedBy: ctx.userId,
					requestedAt: new Date(at - 60_000).toISOString(),
					sentAt: new Date(at - 30_000).toISOString()
				}
			})
			.where(eq(node.id, machine.id))
			.run();
		// stopped, as it is while it restarts
		[...fake.machines.values()][0]!.status = 'stopped';
		await scale(ctx, at);
		expect(nodes.list(ctx).find((n) => n.id === machine.id)!.reclaimedAt).toBeNull();
	});

	it('moves work off a spot machine as soon as its provider gives notice', async () => {
		const { ctx, account, project, env, local } = setup();
		await createPool(ctx, account.id, { spot: true, maxNodes: 2 });
		const { svc, row } = deploy(ctx, project.id, env.id, {
			deploy: { memoryMb: 2048, spot: true }
		});
		await scale(ctx, later(20));
		// an agent that can watch for the notice
		const joined = join(ctx.db, created[0]!.install.token, {
			...hello(4096),
			features: ['spot-notice']
		});
		recordReport(ctx.db, joined.nodeId, { containers: [], revision: null });
		reconcile(ctx.db, ctx.settings);
		const first = row();
		expect(first.nodeId).toBe(joined.nodeId);

		// the spot machine watches its metadata service the way its adapter says; others don't
		expect(buildDesiredState(ctx.db, testSecrets, ctx.settings, joined.nodeId).spotNotice).toBe(
			'aws-imds'
		);
		expect(
			buildDesiredState(ctx.db, testSecrets, ctx.settings, local.id).spotNotice
		).toBeUndefined();

		// two minutes' warning: its work moves while it still runs, and the pool replaces it
		const notice = {
			action: 'terminate',
			at: '2026-12-06T15:02:00.000Z',
			seenAt: '2026-12-06T15:00:00.000Z'
		};
		expect(noticeSpot(ctx, joined.nodeId, notice)).toBe(true);
		const machine = ctx.db.select().from(node).where(eq(node.id, joined.nodeId)).get()!;
		expect(machine).toMatchObject({ cordoned: true, draining: true });
		expect(machine.reclaimedAt).not.toBeNull();
		expect(pools.list(ctx)[0]!.activity).toMatch(
			/gave notice it's taking the spot machine back at 15:02:00 UTC; moving 1 deployment$/
		);
		const moved = ctx.db
			.select()
			.from(deployment)
			.where(eq(deployment.serviceId, svc.id))
			.all()
			.find((d) => d.id !== first.id)!;
		expect(moved.status).toBe('queued');
		await scale(ctx, later(60));
		expect(created).toHaveLength(2);
		expect(pools.list(ctx)[0]!.nodes).toEqual([]);

		// the notice comes with every report after; it's acted on once
		expect(noticeSpot(ctx, joined.nodeId, notice)).toBe(false);
		expect(noticeSpot(ctx, local.id, notice)).toBe(false);
	});

	it("doesn't ask an agent that can't watch for the notice", async () => {
		const { ctx, account, project, env } = setup();
		await createPool(ctx, account.id, { spot: true });
		deploy(ctx, project.id, env.id, { deploy: { memoryMb: 2048, spot: true } });
		await scale(ctx, later(20));
		const machine = enroll(ctx, created[0]!);
		expect(
			buildDesiredState(ctx.db, testSecrets, ctx.settings, machine.id).spotNotice
		).toBeUndefined();
	});

	it('needs a provider that makes spot machines and a spot price', async () => {
		const { ctx, account } = setup();
		await expect(createPool(ctx, account.id, { offer: 'gpu', spot: true })).rejects.toThrow(
			'Lab has no spot price for GPU in fake-1'
		);
	});
});

describe('GPU pools', () => {
	it('grows only for work that needs its GPUs, and the machine knows their memory', async () => {
		const { ctx, account, project, env } = setup();
		const pool = await createPool(ctx, account.id, { name: 'gpu', offer: 'gpu', maxNodes: 1 });
		expect(pool.offer.gpu).toEqual({ model: 'NVIDIA L4', count: 1, vramGb: 24 });

		// too big for the local node, but needs no GPU: a GPU machine isn't added for it
		deploy(ctx, project.id, env.id);
		await scale(ctx, later(20));
		expect(created).toHaveLength(0);

		// more GPUs than the size has
		deploy(ctx, project.id, env.id, {
			deploy: { memoryMb: 2048, gpus: { count: 2, model: null, minVramGb: null } }
		});
		await scale(ctx, later(40));
		expect(created).toHaveLength(0);

		const { row } = deploy(ctx, project.id, env.id, {
			deploy: { memoryMb: 2048, gpus: { count: 1, model: 'L4', minVramGb: 16 } }
		});
		expect(row().message).toBe('Waiting for a node with 1 L4 GPU with 16 GB');
		await scale(ctx, later(60));
		expect(created).toHaveLength(1);

		const joined = join(ctx.db, created[0]!.install.token, {
			...hello(65_536),
			gpus: [{ model: 'NVIDIA L4', vramMb: null }],
			gpuRuntime: true
		});
		recordReport(ctx.db, joined.nodeId, { containers: [], revision: null });
		const machine = ctx.db.select().from(node).where(eq(node.id, joined.nodeId)).get()!;
		expect(machine.offerGpu).toEqual({ model: 'NVIDIA L4', count: 1, vramGb: 24 });
		reconcile(ctx.db, ctx.settings);
		expect(row()).toMatchObject({ nodeId: machine.id, replicaGpus: [['0']] });
	});
});

describe('pools with several sizes', () => {
	/** A machine of `memoryMb` enrolls with the next spec the adapter was asked for. */
	function enrollAs(ctx: Ctx, spec: NodeSpec, memoryMb: number) {
		const joined = join(ctx.db, spec.install.token, { ...hello(memoryMb), cpus: 8 });
		recordReport(ctx.db, joined.nodeId, { containers: [], revision: null });
		return ctx.db.select().from(node).where(eq(node.id, joined.nodeId)).get()!;
	}
	/** Makes `dep` look as if it had been queued `seconds` earlier. */
	const queuedBefore = (ctx: Ctx, id: string, seconds: number) =>
		ctx.db
			.update(deployment)
			.set({ createdAt: new Date(Date.now() - seconds * 1000) })
			.where(eq(deployment.id, id))
			.run();

	it('keeps its sizes cheapest first, and prices its maximum at the dearest', async () => {
		const { ctx, account } = setup();
		const pool = await createPool(ctx, account.id, {
			offer: undefined,
			offers: ['large', 'small']
		});
		expect(pool.sizes.map((s) => s.id)).toEqual(['small', 'large']);
		expect(pool.offer).toMatchObject({ id: 'small', hourly: 0.01 });
		// two machines of the $0.04 size
		expect(pool.monthly).toEqual({ now: 0, max: 58.4 });
	});

	it('grows with the cheapest size that fits the deployment that has waited longest', async () => {
		const { ctx, account, project, env } = setup();
		const pool = await createPool(ctx, account.id, {
			offer: undefined,
			offers: ['small', 'large']
		});
		// 8 GB only fits the large size, and has waited longer than the 2 GB one
		const big = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 8192 } });
		const small = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 2048 } });
		queuedBefore(ctx, big.row().id, 60);
		queuedBefore(ctx, small.row().id, 30);

		await scale(ctx, later(20));
		expect(created.map((c) => c.offer)).toEqual(['large']);
		expect(pools.list(ctx)[0]!.activity).toMatch(/^Adding web-[0-9a-f]{4} \(Large\) for 2 waiting/);
		// the machine says it has 12 GB for work, room for both with 2 GB to spare
		const large = enrollAs(ctx, created[0]!, 12_288);
		reconcile(ctx.db, ctx.settings);
		expect(big.row().nodeId).toBe(large.id);
		expect(small.row().nodeId).toBe(large.id);

		// 3 GB doesn't fit there any more, and the small size is enough for it
		const more = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 3072 } });
		expect(more.row().status).toBe('queued');
		await scale(ctx, later(200));
		expect(created.map((c) => c.offer)).toEqual(['large', 'small']);
		const smallMachine = enrollAs(ctx, created[1]!, 4096);
		reconcile(ctx.db, ctx.settings);
		expect(more.row().nodeId).toBe(smallMachine.id);

		const listed = pools.list(ctx).find((p) => p.id === pool.id)!;
		expect(listed.nodes.map((n) => n.size)).toEqual(['Large', 'Small']);
		// each machine at its own size's price
		expect(listed.monthly).toEqual({ now: 36.5, max: 58.4 });
	});

	it("passes over a size the spend cap can't cover, for work a cheaper size can take", async () => {
		const { ctx, account, project, env } = setup();
		// $20 a month covers a $7.30 machine, not a $29.20 one
		await createPool(ctx, account.id, {
			offer: undefined,
			offers: ['small', 'large'],
			monthlyCap: 20
		});
		const big = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 8192 } });
		const small = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 2048 } });
		queuedBefore(ctx, big.row().id, 60);
		queuedBefore(ctx, small.row().id, 30);
		await scale(ctx, later(20));
		expect(created.map((c) => c.offer)).toEqual(['small']);
		enrollAs(ctx, created[0]!, 4096);
		reconcile(ctx.db, ctx.settings);
		await scale(ctx, later(200));
		expect(created).toHaveLength(1);
		expect(big.row().status).toBe('queued');
	});

	it('checks its sizes, and can change them later', async () => {
		const { ctx, account, project, env } = setup();
		await expect(
			createPool(ctx, account.id, { offer: undefined, offers: ['small', 'gpu'] })
		).rejects.toThrow('either all have GPUs or none do');
		await expect(
			createPool(ctx, account.id, { offer: undefined, offers: ['small', 'steady'], spot: true })
		).rejects.toThrow('no spot price for Steady');
		await expect(
			createPool(ctx, account.id, { offer: undefined, offers: ['small', 'huge'] })
		).rejects.toThrow("huge isn't offered");

		const pool = await createPool(ctx, account.id, { offer: undefined, offers: ['small'] });
		deploy(ctx, project.id, env.id);
		await scale(ctx, later(20));
		enrollAs(ctx, created[0]!, 4096);

		const changed = await pools.update(ctx, pool.id, { offers: ['large', 'steady'] });
		expect(changed.sizes.map((s) => s.id)).toEqual(['steady', 'large']);
		expect(changed.offer.id).toBe('steady');
		// the small machine stays, counted at the dearest size it could be
		expect(changed.nodes.map((n) => n.size)).toEqual([null]);
		expect(changed.monthly).toEqual({ now: 29.2, max: 58.4 });
		await expect(pools.update(ctx, pool.id, { offers: ['gpu', 'large'] })).rejects.toThrow(
			'either all have GPUs'
		);
	});
});

describe('leftover machines', () => {
	it('lists tagged machines no node accounts for, and destroys only those', async () => {
		const { ctx, account, project, env } = setup();
		await createPool(ctx, account.id);
		deploy(ctx, project.id, env.id);
		await scale(ctx, later(20));
		const stray = await fake.adapter.createNode({ apiToken: FAKE_TOKEN, project: 'lab' } as never, {
			...created[0]!,
			name: 'stray'
		});

		expect((await adapters.leftovers(ctx, account.id)).map((m) => m.name)).toEqual(['stray']);
		const pending = ctx.db
			.select()
			.from(joinToken)
			.where(eq(joinToken.poolId, pools.list(ctx)[0]!.id))
			.get()!;
		await expect(
			adapters.destroyLeftover(ctx, account.id, pending.providerNodeId!)
		).rejects.toThrow('not found');
		await adapters.destroyLeftover(ctx, account.id, stray.id);
		expect([...fake.machines.keys()]).toEqual([pending.providerNodeId]);
	});

	it('finds the machine of a node whose create Tramline never heard back from', async () => {
		const { ctx, account } = setup();
		const machine = { account: account.id, region: 'fake-1', offer: 'small', cordoned: false };
		await adapters.provision(ctx, { ...machine, name: 'web-1' }, 'http://tramline.test');
		await adapters.provision(ctx, { ...machine, name: 'web-2' }, 'http://tramline.test');
		// Tramline restarted while the adapter was still creating them
		ctx.db.update(joinToken).set({ providerNodeId: null }).run();
		const [one, two] = created.map((spec) => enroll(ctx, spec));
		expect(one!.providerNodeId).toBeNull();

		await nodes.remove(ctx, one!.id);
		expect([...fake.machines.values()].map((m) => m.name)).toEqual(['web-2']);
		// a machine that's gone already leaves nothing to destroy
		fake.machines.clear();
		await nodes.remove(ctx, two!.id);
		expect(nodes.list(ctx).map((n) => n.name)).toEqual(['local']);
	});

	it('matches machine names the way providers spell node names', () => {
		expect(adapters.namedFor('web-1', 'web-1')).toBe(true);
		expect(adapters.namedFor('tl-1web', '1web')).toBe(true);
		const long = 'a'.repeat(60);
		expect(adapters.namedFor(long.slice(0, 50), long)).toBe(true);
		expect(adapters.namedFor('web-10', 'web-1')).toBe(false);
		expect(adapters.namedFor('web', 'web-1')).toBe(false);
	});
});
