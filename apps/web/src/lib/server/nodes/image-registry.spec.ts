import type { AgentHello } from '@tramline/contracts';
import { scryptSync } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deployment, node } from '../db/schema';
import * as changes from '../domain/changes';
import type { Ctx } from '../domain/context';
import { copyDeployment } from '../domain/deployments';
import * as environments from '../domain/environments';
import * as nodes from '../domain/nodes';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import { buildDesiredState } from './desired';
import {
	ensureRegistryHost,
	keptImages,
	REGISTRY_ADDRESS,
	REGISTRY_GATE_TARGET,
	REGISTRY_HISTORY,
	REGISTRY_PORT,
	registryHost,
	registryImage
} from './image-registry';
import { meshNetworkName } from './mesh';
import { reconcile } from './reconciler';
import { ensureLocalNode, join, recordHello, recordReport } from './registry';

const KEY = (n: number) => `${String(n).padStart(43, 'A')}=`;
const DIGEST = (c: string) => `sha256:${c.repeat(64)}`;
// what the gate checks a password against, worked out here the way the gate does
const scrypt = (password: string, salt: string) =>
	scryptSync(password, salt, 32, { N: 16_384, r: 8, p: 1 }).toString('hex');

const hello = (n: number, features: string[] = ['registry']): AgentHello => ({
	protocol: 1,
	agentVersion: 'test',
	hostname: 'box',
	os: 'linux',
	arch: 'arm64',
	cpus: 4,
	memoryMb: 8192,
	docker: { version: '27.0.0' },
	features,
	mesh: { publicKey: KEY(n), endpoint: n === 1 ? null : `remote${n}.test:51820` }
});

/** The local node and one more, both in the mesh, with agents that know the registry unless told. */
function cluster(features = ['registry']) {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-reg-')) };
	const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, local.id, hello(1, features));
	const created = nodes.createJoinToken(ctx, { name: 'remote' }, 'http://x');
	const joined = join(ctx.db, created.token, hello(2, features));
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const svc = services.create(ctx, {
		projectId: project.id,
		kind: 'repo',
		source: {
			type: 'repo',
			repo: 'https://github.com/acme/api',
			branch: 'main',
			rootDirectory: '/'
		}
	});
	return { ctx, local: local.id, remote: joined.nodeId, env: env!, svc };
}

const row = (ctx: Ctx, id: string) =>
	ctx.db.select().from(deployment).where(eq(deployment.id, id)).get()!;

const built = (ctx: Ctx, nodeId: string, id: string, image: string) =>
	recordReport(ctx.db, nodeId, {
		revision: null,
		containers: [],
		builds: [{ deploymentId: id, state: 'succeeded', image, commit: 'a'.repeat(40), error: null }]
	});

/** A copy of a deployment, pinned to another node. */
function moveTo(ctx: Ctx, source: typeof deployment.$inferSelect, nodeId: string) {
	const config = { ...source.config, deploy: { ...source.config.deploy, node: nodeId } };
	return copyDeployment(
		ctx.db,
		{ ...source, config },
		{ createdBy: null, dataDir: ctx.settings.dataDir, log: 'moved' }
	);
}

describe('image registry', () => {
	it('knows its own images by their digest there', () => {
		const image = `${REGISTRY_ADDRESS}/tramline/svc_1@${DIGEST('a')}`;
		expect(registryImage(image)).toEqual({ repository: 'tramline/svc_1', digest: DIGEST('a') });
		for (const other of [
			'sha256:abc',
			'tramline/svc_1:dep_1',
			`${REGISTRY_ADDRESS}/tramline/svc_1:dep_1`,
			`ghcr.io/acme/api@${DIGEST('a')}`,
			`${REGISTRY_ADDRESS}/library/redis@${DIGEST('a')}`,
			null
		]) {
			expect(registryImage(other)).toBeNull();
		}
	});

	it('comes with a second node, on the one next to the control plane', () => {
		const { ctx, local } = cluster();
		expect(registryHost(ctx.db)).toBeUndefined();
		reconcile(ctx.db, ctx.settings);
		expect(registryHost(ctx.db)?.id).toBe(local);
		// it stays put
		expect(ensureRegistryHost(ctx.db)).toBeNull();
	});

	it('waits for agents that know it, and never picks a spot or pool machine', () => {
		const { ctx } = cluster(['tunnel']);
		reconcile(ctx.db, ctx.settings);
		expect(registryHost(ctx.db)).toBeUndefined();

		const other = cluster();
		other.ctx.db.update(node).set({ name: 'home' }).where(eq(node.id, other.local)).run();
		other.ctx.db.update(node).set({ spot: true }).where(eq(node.id, other.local)).run();
		reconcile(other.ctx.db, other.ctx.settings);
		expect(registryHost(other.ctx.db)?.id).toBe(other.remote);
	});

	it('tells each node how to reach it, and its host who may come in', () => {
		const { ctx, local, remote } = cluster();
		reconcile(ctx.db, ctx.settings);

		const onRemote = buildDesiredState(ctx.db, testSecrets, ctx.settings, remote);
		expect(onRemote.registry).toMatchObject({
			address: REGISTRY_ADDRESS,
			meshPort: REGISTRY_PORT,
			username: remote,
			host: null
		});
		expect(onRemote.registry!.password).toMatch(/^[A-Za-z0-9_-]{40,}$/);
		expect(onRemote.mesh!.forwards).toContainEqual({
			to: 'remote',
			port: REGISTRY_PORT,
			address: '10.231.0.1'
		});
		// the same password each time
		const again = buildDesiredState(ctx.db, testSecrets, ctx.settings, remote);
		expect(again.registry!.password).toBe(onRemote.registry!.password);

		const onLocal = buildDesiredState(ctx.db, testSecrets, ctx.settings, local);
		expect(onLocal.mesh!.forwards).toContainEqual({
			to: 'local',
			port: REGISTRY_PORT,
			target: REGISTRY_GATE_TARGET,
			network: meshNetworkName(local)
		});
		expect(onLocal.registry!.host!.grants).toEqual(
			[
				{ username: local, passwordScrypt: scrypt(onLocal.registry!.password, local), push: [] },
				{ username: remote, passwordScrypt: scrypt(onRemote.registry!.password, remote), push: [] }
			].sort((a, b) => a.username.localeCompare(b.username))
		);
		// nothing builds, so it may clean up
		expect(onLocal.registry!.host!.sweep).toEqual({
			id: new Date().toISOString().slice(0, 10),
			keep: []
		});
	});

	it('isn’t sent to agents that don’t know it, nor while one node is alone', () => {
		const { ctx, local, remote } = cluster(['tunnel']);
		reconcile(ctx.db, ctx.settings);
		expect(buildDesiredState(ctx.db, testSecrets, ctx.settings, remote).registry).toBeUndefined();

		const alone = seedCtx();
		alone.settings = { ...alone.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tl-')) };
		const { node: only } = ensureLocalNode(alone.db, alone.settings.dataDir);
		recordHello(alone.db, only.id, hello(1));
		reconcile(alone.db, alone.settings);
		expect(registryHost(alone.db)).toBeUndefined();
		expect(
			buildDesiredState(alone.db, testSecrets, alone.settings, only.id).registry
		).toBeUndefined();
		void local;
	});

	it('has builds pushed, then runs the image anywhere without building it again', () => {
		const { ctx, local, remote, env, svc } = cluster();
		services.stageConfig(ctx, svc.id, env.id, { build: { scan: 'off' }, deploy: { node: remote } });
		const [dep] = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		expect(row(ctx, dep!.id)).toMatchObject({ status: 'building', nodeId: remote });

		const onRemote = buildDesiredState(ctx.db, testSecrets, ctx.settings, remote);
		expect(onRemote.builds[0]!.push).toEqual({
			repository: `${REGISTRY_ADDRESS}/tramline/${svc.id}`,
			tag: dep!.id,
			required: false
		});
		// only the node building it may push it, and only under its own tag
		const host = buildDesiredState(ctx.db, testSecrets, ctx.settings, local).registry!.host!;
		expect(host.grants.find((g) => g.username === remote)!.push).toEqual([
			{ repository: `tramline/${svc.id}`, tag: dep!.id }
		]);
		expect(host.grants.find((g) => g.username === local)!.push).toEqual([]);
		// no clean-up while something builds
		expect(host.sweep).toBeNull();

		const image = `${REGISTRY_ADDRESS}/tramline/${svc.id}@${DIGEST('c')}`;
		built(ctx, remote, dep!.id, image);
		reconcile(ctx.db, ctx.settings);
		expect(row(ctx, dep!.id)).toMatchObject({ status: 'deploying', image });

		// moved to the other node, it pulls the image rather than building it again
		const moved = moveTo(ctx, row(ctx, dep!.id), local);
		reconcile(ctx.db, ctx.settings);
		expect(row(ctx, moved.id)).toMatchObject({ status: 'deploying', nodeId: local, image });
		const onLocal = buildDesiredState(ctx.db, testSecrets, ctx.settings, local);
		expect(onLocal.containers.find((c) => c.deploymentId === moved.id)?.image).toBe(image);
	});

	it('spreads a built service’s replicas, once its image is in the registry', () => {
		const { ctx, local, remote, env, svc } = cluster();
		services.stageConfig(ctx, svc.id, env.id, { build: { scan: 'off' }, deploy: { node: remote } });
		const [dep] = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		const image = `${REGISTRY_ADDRESS}/tramline/${svc.id}@${DIGEST('c')}`;
		built(ctx, remote, dep!.id, image);
		reconcile(ctx.db, ctx.settings);

		const source = row(ctx, dep!.id);
		const config = {
			...source.config,
			deploy: { ...source.config.deploy, node: null, replicas: 2 }
		};
		const scaled = copyDeployment(
			ctx.db,
			{ ...source, config },
			{ createdBy: null, dataDir: ctx.settings.dataDir, log: 'scaled' }
		);
		reconcile(ctx.db, ctx.settings);
		expect(new Set(row(ctx, scaled.id).replicaNodes)).toEqual(new Set([local, remote]));
	});

	it('builds again on a node whose agent can’t pull from it', () => {
		const { ctx, local, remote, env, svc } = cluster();
		services.stageConfig(ctx, svc.id, env.id, { build: { scan: 'off' }, deploy: { node: remote } });
		const [dep] = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		const image = `${REGISTRY_ADDRESS}/tramline/${svc.id}@${DIGEST('c')}`;
		built(ctx, remote, dep!.id, image);
		reconcile(ctx.db, ctx.settings);

		recordHello(ctx.db, local, hello(1, ['tunnel']));
		const moved = moveTo(ctx, row(ctx, dep!.id), local);
		reconcile(ctx.db, ctx.settings);
		expect(row(ctx, moved.id)).toMatchObject({ status: 'building', nodeId: local, image: null });
	});

	it('keeps the images deployments may still run, and each service’s recent ones', () => {
		const { ctx, local, env, svc } = cluster();
		services.stageConfig(ctx, svc.id, env.id, { build: { scan: 'off' } });
		const [first] = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		const image = (n: number) =>
			`${REGISTRY_ADDRESS}/tramline/${svc.id}@sha256:${n.toString(16).padStart(64, '0')}`;
		// the oldest is still running; the next is past the history; the rest are recent
		ctx.db
			.update(deployment)
			.set({ status: 'active', image: image(0) })
			.where(eq(deployment.id, first!.id))
			.run();
		const source = row(ctx, first!.id);
		for (let n = 1; n <= REGISTRY_HISTORY + 1; n++) {
			const copy = copyDeployment(ctx.db, source, {
				createdBy: null,
				dataDir: ctx.settings.dataDir,
				log: 'copy'
			});
			ctx.db
				.update(deployment)
				.set({
					status: 'removed',
					image: image(n),
					createdAt: new Date(Date.now() + n * 1000)
				})
				.where(eq(deployment.id, copy.id))
				.run();
		}
		const kept = keptImages(ctx.db).map((k) => k.digest);
		expect(kept).toHaveLength(REGISTRY_HISTORY + 1);
		expect(kept).toContain(registryImage(image(0))!.digest);
		expect(kept).not.toContain(registryImage(image(1))!.digest);
		expect(kept).toContain(registryImage(image(REGISTRY_HISTORY + 1))!.digest);
		void local;
	});

	it('moves to another node when an install admin asks, if its agent can host it', async () => {
		const { ctx, local, remote } = cluster();
		reconcile(ctx.db, ctx.settings);
		const moved = await nodes.update(ctx, remote, { registry: true });
		expect(moved.registry).toBe(true);
		expect(nodes.list(ctx).find((n) => n.id === local)!.registry).toBe(false);

		recordHello(ctx.db, local, hello(1, ['tunnel']));
		await expect(nodes.update(ctx, local, { registry: true })).rejects.toThrow(
			"local's agent can't host the image registry: update it first"
		);
	});
});
