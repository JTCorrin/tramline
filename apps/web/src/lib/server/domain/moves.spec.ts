import type { AgentHello, ServiceConfigPatch } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { backup, deployment, node, nodeMetric, restore, serviceMove, volume } from '../db/schema';
import { buildDesiredState } from '../nodes/desired';
import { containerName } from '../nodes/names';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, join, recordHello, recordReport } from '../nodes/registry';
import { volumeName } from '../nodes/volumes';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import { recordJobReports } from './backups/jobs';
import { restoreBackup } from './backups/records';
import * as changes from './changes';
import * as deployments from './deployments';
import type { Ctx } from './context';
import * as environments from './environments';
import * as moves from './moves';
import * as nodes from './nodes';
import * as projects from './projects';
import * as services from './services';
import { appliedConfig, getStaged } from './staging';

const KEY = (n: number) => `${String(n).padStart(43, 'A')}=`;

const hello = (n: number, endpoint: string | null, memoryMb = 8192): AgentHello => ({
	protocol: 1,
	agentVersion: 'test',
	hostname: `box${n}`,
	os: 'linux',
	arch: 'arm64',
	cpus: 4,
	memoryMb,
	docker: { version: '27.0.0' },
	features: ['volume-handover'],
	mesh: { publicKey: KEY(n), endpoint }
});

/** Two nodes in the mesh: the local one (reachable) and `big`, behind NAT; a project on them. */
function setup(options: { bigMemoryMb?: number; bigInMesh?: boolean } = {}) {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-moves-')) };
	const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, local.id, hello(1, 'local.test:51820'));
	const created = nodes.createJoinToken(ctx, { name: 'big', cordoned: true }, 'http://t.test');
	const bigHello = hello(2, null, options.bigMemoryMb);
	const joined = join(
		ctx.db,
		created.token,
		options.bigInMesh === false ? { ...bigHello, mesh: null } : bigHello
	);
	recordHello(
		ctx.db,
		joined.nodeId,
		options.bigInMesh === false ? { ...bigHello, mesh: null } : bigHello
	);
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	return { ctx, local, big: joined.nodeId, project, env: env! };
}

function addService(ctx: Ctx, projectId: string, envId: string, patch: ServiceConfigPatch = {}) {
	const svc = services.create(ctx, {
		projectId,
		kind: 'image',
		source: { type: 'image', image: 'postgres:17' }
	});
	services.stageConfig(ctx, svc.id, envId, { build: { scan: 'off' }, ...patch });
	return svc;
}

const row = (ctx: Ctx, id: string) =>
	ctx.db.select().from(deployment).where(eq(deployment.id, id)).get()!;

/** Says the deployment's containers run on the node, and lets the reconciler act on it. */
function running(ctx: Ctx, nodeId: string, deploymentId: string, now = Date.now()) {
	recordReport(ctx.db, nodeId, {
		revision: null,
		containers: [
			{
				name: containerName(deploymentId, 0),
				deploymentId,
				replica: 0,
				state: 'running',
				healthy: null,
				exitCode: null,
				restartCount: 0,
				error: null,
				startedAt: new Date(0).toISOString()
			}
		]
	});
	reconcile(ctx.db, ctx.settings, now);
}

/** A service deployed and running on the local node; with `data`, it has a volume. */
function deployed(data: boolean, options: Parameters<typeof setup>[0] = {}) {
	const s = setup(options);
	const svc = addService(s.ctx, s.project.id, s.env.id, {
		deploy: { node: s.local.id, memoryRequestMb: 512 },
		...(data ? { volume: { mountPath: '/var/lib/postgresql/data' } } : {})
	});
	const [dep] = changes.deploy(s.ctx, s.env.id);
	reconcile(s.ctx.db, s.ctx.settings);
	running(s.ctx, s.local.id, dep!.id);
	expect(row(s.ctx, dep!.id).status).toBe('active');
	return { ...s, svc, dep: row(s.ctx, dep!.id) };
}

const desired = (ctx: Ctx, nodeId: string) =>
	buildDesiredState(ctx.db, testSecrets, ctx.settings, nodeId);

const move = (ctx: Ctx, id: string) =>
	ctx.db.select().from(serviceMove).where(eq(serviceMove.id, id)).get()!;

/** Both agents say the copy arrived, with these hashes. */
function copied(ctx: Ctx, m: { id: string }, from: string, to: string, sent = 'a', got = 'a') {
	recordReport(ctx.db, to, {
		revision: null,
		containers: [],
		transfers: [
			{ id: m.id, role: 'receive', state: 'succeeded', bytes: 4096, sha256: got.repeat(64) }
		]
	});
	recordReport(ctx.db, from, {
		revision: null,
		containers: [],
		transfers: [
			{
				id: m.id,
				role: 'send',
				state: 'succeeded',
				bytes: 4096,
				total: 4096,
				sha256: sent.repeat(64)
			}
		]
	});
	reconcile(ctx.db, ctx.settings);
}

function insertBackup(
	ctx: Ctx,
	values: Pick<typeof backup.$inferInsert, 'volumeId' | 'nodeId' | 'status'>
) {
	ctx.db
		.insert(backup)
		.values({
			id: 'bkp_1',
			organizationId: ctx.organizationId,
			kind: 'postgres',
			trigger: 'manual',
			objectKey: 'k',
			wrappedKey: 'w',
			...values
		})
		.run();
}

describe('moving services between nodes', () => {
	it('is for install admins signed in, not API tokens', () => {
		const { ctx, local, big } = setup();
		const viaToken = { ...ctx, token: { id: 'tok_1', name: 'ci', scopes: ['deploy' as const] } };
		expect(() => moves.moveServices(viaToken, local.id, { to: big })).toThrow(
			/Only this install's admins can move services/
		);
		expect(() => moves.listMoves(viaToken, local.id)).toThrow(/Only this install's admins/);
	});

	it('says what a move involves without doing it, on a dry run', () => {
		const { ctx, local, big, svc } = deployed(true);
		const plan = moves.moveServices(ctx, local.id, { to: big, dryRun: true });
		expect(plan).toMatchObject({
			from: { id: local.id, name: 'local' },
			to: { id: big, name: 'big' },
			problems: [],
			moves: [],
			services: [
				{
					serviceId: svc.id,
					kind: 'data',
					memoryMb: 512,
					problems: [],
					// no backup to go by yet
					bytes: null,
					downtimeSeconds: null
				}
			]
		});
		expect(ctx.db.select().from(serviceMove).all()).toEqual([]);
	});

	it('refuses a target without the room, or outside the mesh for data', () => {
		const small = deployed(true, { bigMemoryMb: 256 });
		expect(moves.moveServices(small.ctx, small.local.id, { to: small.big }).problems).toEqual([
			'big has 256 MB of memory free, and these reserve 512 MB'
		]);

		const offMesh = deployed(true, { bigInMesh: false });
		const plan = moves.moveServices(offMesh.ctx, offMesh.local.id, { to: offMesh.big });
		expect(plan.services[0]!.problems).toEqual([
			"big isn't in the mesh, so data can't be copied to it"
		]);
		expect(plan.moves).toEqual([]);
	});

	it('moves a service without data with no downtime, and pins it there', () => {
		const { ctx, local, big, svc, env, dep } = deployed(false);
		// a staged pin would undo the move on the next deploy: it goes
		services.stageConfig(ctx, svc.id, env.id, { deploy: { node: big, memoryRequestMb: 256 } });
		const [started] = moves.moveServices(ctx, local.id, { to: big }).moves;
		expect(getStaged(ctx.db, env.id, svc.id).config?.deploy).toEqual({ memoryRequestMb: 256 });
		expect(started).toMatchObject({ kind: 'stateless', status: 'switching' });
		reconcile(ctx.db, ctx.settings);
		const next = row(ctx, started!.deploymentId!);
		expect(next).toMatchObject({ nodeId: big, status: 'deploying' });
		expect(appliedConfig(ctx.db, svc.id, env.id)!.deploy.node).toBe(big);
		// the old one keeps running until the new one is up
		expect(desired(ctx, local.id).containers.map((c) => c.deploymentId)).toEqual([dep.id]);

		running(ctx, big, next.id);
		expect(move(ctx, started!.id)).toMatchObject({ status: 'succeeded', oldCopy: null });
		expect(row(ctx, dep.id).status).toBe('removed');
	});

	it('copies the data over the mesh, then switches the service over', () => {
		const { ctx, local, big, svc, env, dep } = deployed(true);
		const vol = ctx.db.select().from(volume).get()!;
		const [started] = moves.moveServices(ctx, local.id, { to: big }).moves;
		expect(started).toMatchObject({ kind: 'data', status: 'copying' });
		const m = move(ctx, started!.id);

		// the source sends, stopping the service; the target receives, behind a mesh forward
		const source = desired(ctx, local.id);
		expect(source.transfers).toEqual([
			{
				id: m.id,
				role: 'send',
				volume: volumeName(vol.id),
				port: m.port,
				token: expect.stringMatching(/^[0-9a-f]{64}$/),
				stop: [containerName(dep.id, 0)]
			}
		]);
		const target = desired(ctx, big);
		expect(target.transfers).toEqual([{ ...source.transfers![0]!, role: 'receive', stop: [] }]);
		expect(target.mesh!.forwards).toContainEqual({
			to: 'local',
			port: m.port,
			target: `${m.id}.transfer.mesh.tramline.internal:7700`,
			network: `tl-mesh-${big}`
		});
		expect(source.mesh!.forwards).toContainEqual({
			to: 'remote',
			port: m.port,
			address: target.mesh!.address
		});
		// nothing may start it meanwhile: a redeploy waits
		const again = deployments.redeploy(ctx, dep.id);
		reconcile(ctx.db, ctx.settings);
		expect(row(ctx, again!.id).message).toBe('Waiting while its data is copied to big');

		copied(ctx, m, local.id, big);
		const switched = move(ctx, m.id);
		expect(switched).toMatchObject({ status: 'switching', port: null, token: null });
		expect(ctx.db.select().from(volume).get()!.nodeId).toBe(big);
		const next = row(ctx, switched.deploymentId!);
		expect(next.nodeId).toBe(big);
		// the source runs none of it, even if its agent forgets it stopped it
		expect(desired(ctx, local.id).containers).toEqual([]);
		expect(desired(ctx, local.id).transfers).toBeUndefined();

		running(ctx, big, next.id);
		const done = move(ctx, m.id);
		expect(done).toMatchObject({ status: 'succeeded', oldCopy: 'kept' });
		expect(appliedConfig(ctx.db, svc.id, env.id)!.deploy.node).toBe(big);

		// the source keeps its copy for a day, then deletes it
		expect(desired(ctx, local.id).deletedVolumes).toEqual([]);
		reconcile(ctx.db, ctx.settings, Date.now() + moves.KEEP_OLD_COPY_MS + 60_000);
		expect(desired(ctx, local.id).deletedVolumes).toEqual([volumeName(vol.id)]);
		// never the target's, which the service now uses
		expect(desired(ctx, big).deletedVolumes).toEqual([]);
		recordReport(ctx.db, local.id, { revision: null, containers: [], volumes: [] });
		expect(move(ctx, m.id).oldCopy).toBe('removed');
		expect(moves.listMoves(ctx, big)[0]).toMatchObject({
			status: 'succeeded',
			bytes: 4096,
			oldCopyUntil: null
		});
	});

	/** A move whose data has arrived, with the service about to start on the target. */
	function switching() {
		const s = deployed(true);
		const [started] = moves.moveServices(s.ctx, s.local.id, { to: s.big }).moves;
		copied(s.ctx, started!, s.local.id, s.big);
		return { ...s, moveId: started!.id };
	}

	it('keeps a deploy made during the copy, on the target', () => {
		const { ctx, local, big, svc, env, dep } = deployed(true);
		const [started] = moves.moveServices(ctx, local.id, { to: big }).moves;
		services.stageConfig(ctx, svc.id, env.id, { source: { type: 'image', image: 'postgres:18' } });
		const [mine] = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		expect(row(ctx, mine!.id).status).toBe('queued');

		copied(ctx, started!, local.id, big);
		running(ctx, big, move(ctx, started!.id).deploymentId!);
		running(ctx, big, mine!.id);
		expect(row(ctx, mine!.id)).toMatchObject({ status: 'active', nodeId: big });
		expect(row(ctx, mine!.id).config.source).toMatchObject({ image: 'postgres:18' });
		expect(appliedConfig(ctx.db, svc.id, env.id)!.deploy.node).toBe(big);
		expect(move(ctx, started!.id).status).toBe('succeeded');
		expect(row(ctx, dep.id).status).toBe('removed');
	});

	it('follows a deploy that takes over while the service is starting on the target', () => {
		const { ctx, local, big, dep, moveId } = switching();
		const first = move(ctx, moveId).deploymentId!;
		const mine = deployments.redeploy(ctx, first)!;
		reconcile(ctx.db, ctx.settings);
		// it takes over before the move's own deployment was ever up
		ctx.db.update(deployment).set({ status: 'removed' }).where(eq(deployment.id, first)).run();
		reconcile(ctx.db, ctx.settings);
		expect(move(ctx, moveId)).toMatchObject({ status: 'switching', deploymentId: mine.id });

		running(ctx, big, mine.id);
		expect(row(ctx, mine.id).status).toBe('active');
		expect(move(ctx, moveId)).toMatchObject({ status: 'succeeded', partialCopy: null });
		expect(ctx.db.select().from(volume).get()!.nodeId).toBe(big);
		// the newer data is on the target: that's never what gets deleted
		expect(desired(ctx, big).deletedVolumes).toEqual([]);
		expect(desired(ctx, local.id).containers).toEqual([]);
		expect(row(ctx, dep.id).status).toBe('removed');
	});

	it('still goes back when nothing comes up on the target', () => {
		const { ctx, local, moveId } = switching();
		const first = move(ctx, moveId).deploymentId!;
		const mine = deployments.redeploy(ctx, first)!;
		for (const id of [first, mine.id]) {
			ctx.db.update(deployment).set({ status: 'failed' }).where(eq(deployment.id, id)).run();
		}
		reconcile(ctx.db, ctx.settings);
		expect(move(ctx, moveId).status).toBe('failed');
		expect(ctx.db.select().from(volume).get()!.nodeId).toBe(local.id);
	});

	it('gives a build that took over the time it needs', () => {
		const { ctx, moveId } = switching();
		const first = move(ctx, moveId).deploymentId!;
		ctx.db.update(deployment).set({ status: 'building' }).where(eq(deployment.id, first)).run();
		const start = Date.now();
		for (let minutes = 5; minutes <= 60; minutes += 5) {
			moves.advanceMoves(ctx.db, ctx.settings, start + minutes * 60_000);
		}
		expect(move(ctx, moveId).status).toBe('switching');
	});

	it('takes turns with backups and restores of the same data', () => {
		const { ctx, local, big } = deployed(true);
		const vol = ctx.db.select().from(volume).get()!;
		insertBackup(ctx, { volumeId: vol.id, nodeId: local.id, status: 'running' });
		expect(moves.moveServices(ctx, local.id, { to: big }).services[0]!.problems).toEqual([
			'A backup or restore of its data is running; move it once that finishes'
		]);
		ctx.db.update(backup).set({ status: 'succeeded' }).run();
		moves.moveServices(ctx, local.id, { to: big });
		expect(() => restoreBackup(ctx, 'bkp_1')).toThrow('moving to another node');
	});

	it('restores a backup made before the service moved', () => {
		const { ctx, local, big, moveId } = switching();
		running(ctx, big, move(ctx, moveId).deploymentId!);
		const vol = ctx.db.select().from(volume).get()!;
		insertBackup(ctx, { volumeId: vol.id, nodeId: local.id, status: 'succeeded' });
		restoreBackup(ctx, 'bkp_1');
		const [job] = ctx.db.select().from(restore).all();
		const report = { backups: [], restores: [{ id: job!.id, state: 'succeeded' as const }] };
		// the node it was made on has no say in it now
		recordJobReports(ctx.db, local.id, report);
		expect(ctx.db.select().from(restore).get()!.status).toBe('pending');
		recordJobReports(ctx.db, big, report);
		expect(ctx.db.select().from(restore).get()!.status).toBe('succeeded');
	});

	it("leaves the service where it was when the copy doesn't match", () => {
		const { ctx, local, big, dep } = deployed(true);
		const [started] = moves.moveServices(ctx, local.id, { to: big }).moves;
		const vol = ctx.db.select().from(volume).get()!;
		copied(ctx, started!, local.id, big, 'a', 'b');

		expect(move(ctx, started!.id)).toMatchObject({
			status: 'failed',
			error: "The copy doesn't match what was sent",
			partialCopy: 'remove'
		});
		expect(vol.nodeId).toBe(local.id);
		expect(ctx.db.select().from(volume).get()!.nodeId).toBe(local.id);
		// the source starts it again, and the target deletes its partial copy
		expect(desired(ctx, local.id).transfers).toBeUndefined();
		expect(desired(ctx, local.id).containers.map((c) => c.deploymentId)).toEqual([dep.id]);
		expect(desired(ctx, big).deletedVolumes).toEqual([volumeName(vol.id)]);
	});

	it('gives up a copy that stalls, or that an agent says failed', () => {
		const a = deployed(true);
		const [stalled] = moves.moveServices(a.ctx, a.local.id, { to: a.big }).moves;
		reconcile(a.ctx.db, a.ctx.settings, Date.now() + moves.STALL_MS + 60_000);
		expect(move(a.ctx, stalled!.id)).toMatchObject({
			status: 'failed',
			error: 'The copy made no progress for 15 minutes'
		});

		const b = deployed(true);
		const [broken] = moves.moveServices(b.ctx, b.local.id, { to: b.big }).moves;
		recordReport(b.ctx.db, b.big, {
			revision: null,
			containers: [],
			transfers: [
				{
					id: broken!.id,
					role: 'receive',
					state: 'failed',
					error: 'this node has 10 MB free, and the data needs 900 MB'
				}
			]
		});
		// a node speaks only for its own end
		recordReport(b.ctx.db, b.local.id, {
			revision: null,
			containers: [],
			transfers: [{ id: broken!.id, role: 'receive', state: 'succeeded', bytes: 1 }]
		});
		reconcile(b.ctx.db, b.ctx.settings);
		expect(move(b.ctx, broken!.id)).toMatchObject({
			status: 'failed',
			error: 'big: this node has 10 MB free, and the data needs 900 MB',
			receivedBytes: 0
		});
	});

	it("goes back to the source when it doesn't start on the target", () => {
		const { ctx, local, big, svc, env } = deployed(true);
		const [started] = moves.moveServices(ctx, local.id, { to: big }).moves;
		copied(ctx, started!, local.id, big);
		const next = move(ctx, started!.id).deploymentId!;
		ctx.db
			.update(deployment)
			.set({ status: 'failed', message: 'Image is for another platform' })
			.where(eq(deployment.id, next))
			.run();
		reconcile(ctx.db, ctx.settings);

		expect(move(ctx, started!.id)).toMatchObject({
			status: 'failed',
			error: "It didn't start on big: Image is for another platform",
			partialCopy: 'remove'
		});
		expect(ctx.db.select().from(volume).get()!.nodeId).toBe(local.id);
		expect(appliedConfig(ctx.db, svc.id, env.id)!.deploy.node).toBe(local.id);
		const back = ctx.db
			.select()
			.from(deployment)
			.all()
			.filter((d) => d.nodeId === local.id && d.status !== 'removed' && d.status !== 'failed');
		expect(back.at(-1)!.config.deploy.node).toBe(local.id);
	});

	it('drains a node, moving what draining leaves behind', () => {
		const { ctx, local, big, svc } = deployed(true);
		const result = moves.drainTo(ctx, local.id, big);
		expect(result).toMatchObject({
			moved: 0,
			problems: [],
			moves: [{ serviceId: svc.id, kind: 'data', status: 'copying' }]
		});
		expect(result.kept.map((k) => k.service)).toEqual([svc.name]);
	});

	it('checks what stands in the way first', () => {
		const { ctx, local, big, svc, env } = deployed(true);
		expect(() => moves.moveServices(ctx, local.id, { to: 'node_nope' })).toThrow(/Node not found/);
		expect(() =>
			moves.moveServices(ctx, big, {
				to: local.id,
				services: [{ serviceId: svc.id, environmentId: env.id }]
			})
		).toThrow("That service doesn't run on big");
		expect(moves.moveServices(ctx, local.id, { to: local.id, dryRun: true }).problems).toContain(
			'Choose another node to move to'
		);

		// the data is bigger than the target's free disk (going by its newest backup)
		const vol = ctx.db.select().from(volume).get()!;
		ctx.db
			.insert(backup)
			.values({
				id: 'bak_1',
				volumeId: vol.id,
				organizationId: ctx.organizationId,
				kind: 'postgres',
				trigger: 'manual',
				status: 'succeeded',
				objectKey: 'k',
				wrappedKey: 'w',
				size: 30e9
			})
			.run();
		ctx.db
			.insert(nodeMetric)
			.values({
				step: 60,
				bucket: 1,
				nodeId: big,
				samples: 1,
				cpuSum: 0,
				cpuMax: 0,
				memoryUsedSum: 0,
				memoryUsedMax: 0,
				memoryTotal: 8192,
				diskUsed: 30 * 1024,
				diskTotal: 40 * 1024
			})
			.run();
		const plan = moves.moveServices(ctx, local.id, { to: big, dryRun: true });
		expect(plan.services[0]).toMatchObject({ bytes: 30e9, downtimeSeconds: 984 });
		expect(plan.problems).toEqual(['big has 10 GB of disk free, and the data is about 30 GB']);

		// a spot machine takes no data, and a service that's moving can't move again
		ctx.db.update(node).set({ spot: true }).where(eq(node.id, big)).run();
		expect(
			moves.moveServices(ctx, local.id, { to: big, dryRun: true }).services[0]!.problems
		).toEqual(['big is a spot machine, and data stays off those']);
		ctx.db.update(node).set({ spot: false }).where(eq(node.id, big)).run();
		ctx.db.delete(backup).run();
		ctx.db.update(volume).set({ nodeId: big }).where(eq(volume.id, vol.id)).run();
		expect(
			moves.moveServices(ctx, local.id, { to: big, dryRun: true }).services[0]!.problems
		).toEqual(["Its data isn't on this node"]);
		ctx.db.update(volume).set({ nodeId: local.id }).where(eq(volume.id, vol.id)).run();
		const [started] = moves.moveServices(ctx, local.id, { to: big }).moves;
		expect(started!.status).toBe('copying');
		expect(
			moves.moveServices(ctx, local.id, { to: big, dryRun: true }).services[0]!.problems
		).toEqual(['Already moving']);
	});

	it('records progress from each end, and gives up when the service goes', () => {
		const { ctx, local, big, svc } = deployed(true);
		const [started] = moves.moveServices(ctx, local.id, { to: big }).moves;
		recordReport(ctx.db, local.id, {
			revision: null,
			containers: [],
			transfers: [{ id: started!.id, role: 'send', state: 'running', bytes: 100, total: 1000 }]
		});
		expect(move(ctx, started!.id)).toMatchObject({ sentBytes: 100, totalBytes: 1000 });
		expect(moves.listMoves(ctx, local.id)[0]).toMatchObject({ bytes: 100, total: 1000 });

		services.remove(ctx, svc.id);
		reconcile(ctx.db, ctx.settings);
		expect(move(ctx, started!.id)).toMatchObject({
			status: 'failed',
			error: 'The service was deleted'
		});
	});

	it("drains without moving when nothing's left, and won't move to a node that's away", () => {
		const { ctx, local, big } = deployed(false);
		// big runs nothing, so draining it leaves nothing to move
		expect(moves.drainTo(ctx, big, local.id)).toEqual({
			moved: 0,
			kept: [],
			moves: [],
			problems: []
		});

		ctx.db
			.update(node)
			.set({ lastSeenAt: new Date(0), draining: true })
			.where(eq(node.id, big))
			.run();
		expect(moves.moveServices(ctx, local.id, { to: big, dryRun: true }).problems).toEqual([
			'big is offline',
			'big is draining'
		]);
	});

	it('gives up when a node goes mid-copy, and checks GPUs', () => {
		const { ctx, local, big } = deployed(true);
		const [started] = moves.moveServices(ctx, local.id, { to: big }).moves;
		ctx.db.delete(node).where(eq(node.id, big)).run();
		reconcile(ctx.db, ctx.settings);
		expect(move(ctx, started!.id)).toMatchObject({ status: 'failed', error: 'A node was removed' });

		const other = deployed(false);
		other.ctx.db
			.update(deployment)
			.set({
				config: {
					...other.dep.config,
					deploy: { ...other.dep.config.deploy, gpus: { count: 1, model: null, minVramGb: null } }
				}
			})
			.where(eq(deployment.id, other.dep.id))
			.run();
		expect(
			moves.moveServices(other.ctx, other.local.id, { to: other.big, dryRun: true }).services[0]!
				.problems
		).toContain('It needs 1 GPU per replica');
	});

	it('copies several services at once, each on a port of its own', () => {
		const { ctx, local, big, project, env } = deployed(true);
		addService(ctx, project.id, env.id, {
			deploy: { node: local.id, memoryRequestMb: 256 },
			volume: { mountPath: '/data' }
		});
		const [second] = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		running(ctx, local.id, second!.id);
		const plan = moves.moveServices(ctx, local.id, { to: big });
		expect(plan.moves.map((m) => m.status)).toEqual(['copying', 'copying']);
		const sends = desired(ctx, local.id).transfers!;
		const receives = desired(ctx, big).transfers!;
		expect(sends.map((t) => t.role)).toEqual(['send', 'send']);
		expect(receives.map((t) => t.role)).toEqual(['receive', 'receive']);
		expect(new Set(sends.map((t) => t.port)).size).toBe(2);
		expect(receives.map((t) => t.port).sort()).toEqual(sends.map((t) => t.port).sort());
	});
});
