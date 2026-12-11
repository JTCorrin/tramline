import { fakeAdapter, FAKE_TOKEN, type NodeSpec } from '@tramline/adapter-sdk';
import type { AgentHello, ServiceConfigPatch } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { registerAdapter } from '../adapters/registry';
import { deployment } from '../db/schema';
import * as adapters from '../domain/adapters';
import * as changes from '../domain/changes';
import type { Ctx } from '../domain/context';
import * as deployments from '../domain/deployments';
import * as environments from '../domain/environments';
import * as nodes from '../domain/nodes';
import * as pools from '../domain/pools';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import { buildDesiredState } from './desired';
import { REGISTRY_ADDRESS } from './image-registry';
import { reconcile } from './reconciler';
import { ensureLocalNode, join, recordHello, recordReport } from './registry';

// machines a pool of build machines creates, through an adapter of this file's own
let fake = fakeAdapter();
let created: NodeSpec[] = [];
type Creds = Parameters<typeof fake.adapter.validate>[0];
registerAdapter({
	...fake.adapter,
	meta: { ...fake.adapter.meta, id: 'fake-builders' },
	listOffers: (creds: Creds, region: string) => fake.adapter.listOffers(creds, region),
	listNodes: (creds: Creds) => fake.adapter.listNodes(creds),
	getNode: (creds: Creds, id: string) => fake.adapter.getNode(creds, id),
	createNode: (creds: Creds, spec: NodeSpec) => fake.adapter.createNode(creds, spec),
	destroyNode: (creds: Creds, id: string) => fake.adapter.destroyNode(creds, id)
} as never);

beforeEach(() => {
	fake = fakeAdapter({ onCreate: (spec) => created.push(spec) });
	created = [];
});

const KEY = (n: number) => `${String(n).padStart(43, 'A')}=`;
const DIGEST = (c: string) => `sha256:${c.repeat(64)}`;

const hello = (n: number, memoryMb = 8192, features = ['registry']): AgentHello => ({
	protocol: 1,
	agentVersion: 'test',
	hostname: 'box',
	os: 'linux',
	arch: 'arm64',
	cpus: 4,
	memoryMb,
	docker: { version: '27.0.0' },
	features,
	mesh: { publicKey: KEY(n), endpoint: n === 1 ? null : `remote${n}.test:51820` }
});

/** The local node and `remote`, both in the mesh, so the registry is up on `local`. */
function cluster(options: { remoteMb?: number; features?: string[] } = {}) {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-bld-')) };
	const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, local.id, hello(1, 8192, options.features));
	recordReport(ctx.db, local.id, { containers: [], revision: null });
	const remote = machine(ctx, 'remote', 2, options.remoteMb, options.features);
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	reconcile(ctx.db, ctx.settings);
	return { ctx, local: local.id, remote, project, env: env! };
}

/** Another node joins the mesh. */
function machine(ctx: Ctx, name: string, n: number, memoryMb?: number, features?: string[]) {
	const token = nodes.createJoinToken(ctx, { name }, 'http://x').token;
	const joined = join(ctx.db, token, hello(n, memoryMb, features));
	recordReport(ctx.db, joined.nodeId, { containers: [], revision: null });
	return joined.nodeId;
}

/** Deploys a new service; a repo one unless it's given an image. */
function deploy(
	ctx: Ctx,
	projectId: string,
	envId: string,
	patch: ServiceConfigPatch = {},
	image?: string
) {
	const svc = services.create(
		ctx,
		image
			? { projectId, kind: 'image', source: { type: 'image', image } }
			: {
					projectId,
					kind: 'repo',
					source: {
						type: 'repo',
						repo: 'https://github.com/acme/api',
						branch: 'main',
						rootDirectory: '/'
					}
				}
	);
	services.stageConfig(ctx, svc.id, envId, { build: { scan: 'off' }, ...patch });
	const dep = changes.deploy(ctx, envId).find((d) => d.serviceId === svc.id)!;
	reconcile(ctx.db, ctx.settings);
	return {
		svc,
		id: dep.id,
		row: () => ctx.db.select().from(deployment).where(eq(deployment.id, dep.id)).get()!
	};
}

/** The node building a deployment reports it built and pushed. */
function built(ctx: Ctx, nodeId: string, id: string, image: string) {
	recordReport(ctx.db, nodeId, {
		revision: null,
		containers: [],
		builds: [{ deploymentId: id, state: 'succeeded', image, commit: 'c'.repeat(40), error: null }]
	});
	reconcile(ctx.db, ctx.settings);
}

const pushed = (serviceId: string, c = 'a') =>
	`${REGISTRY_ADDRESS}/tramline/${serviceId}@${DIGEST(c)}`;

describe('build machines', () => {
	it('take every build, which then runs on another node', async () => {
		const { ctx, local, remote, project, env } = cluster();
		await nodes.update(ctx, remote, { builds: 'only' });
		expect(nodes.list(ctx).find((n) => n.id === remote)!.builds).toBe('only');

		const app = deploy(ctx, project.id, env.id);
		expect(app.row()).toMatchObject({
			status: 'building',
			nodeId: remote,
			buildNode: 'remote',
			placeAfterBuild: true,
			message: 'Waiting for the builder'
		});
		// its image has to reach the registry, as it runs elsewhere
		const job = buildDesiredState(ctx.db, testSecrets, ctx.settings, remote).builds[0]!;
		expect(job.push).toMatchObject({ tag: app.id, required: true });

		// a second build waits for the first, rather than building where it runs
		const second = deploy(ctx, project.id, env.id);
		expect(second.row()).toMatchObject({
			status: 'queued',
			message: 'Waiting for a build machine: remote is building'
		});

		const image = pushed(app.svc.id);
		built(ctx, remote, app.id, image);
		// back in the queue with its image, then placed where services run
		expect(app.row()).toMatchObject({ status: 'queued', nodeId: null, image });
		reconcile(ctx.db, ctx.settings);
		expect(app.row()).toMatchObject({ status: 'deploying', nodeId: local, image });
		expect(second.row()).toMatchObject({ status: 'building', nodeId: remote });
		expect(deployments.get(ctx, app.id)).toMatchObject({
			buildNode: 'remote',
			commit: 'c'.repeat(40)
		});
		const onLocal = buildDesiredState(ctx.db, testSecrets, ctx.settings, local);
		expect(onLocal.containers.find((c) => c.deploymentId === app.id)?.image).toBe(image);

		// it runs nothing else
		const web = deploy(ctx, project.id, env.id, {}, 'traefik/whoami');
		expect(web.row()).toMatchObject({ status: 'deploying', nodeId: local });
		await nodes.update(ctx, local, { cordoned: true });
		const later = deploy(ctx, project.id, env.id, {}, 'traefik/whoami');
		expect(later.row()).toMatchObject({
			status: 'queued',
			message: 'Waiting for a node: every online node is cordoned'
		});
	});

	it('fail a build whose image didn’t reach the registry', async () => {
		const { ctx, remote, project, env } = cluster();
		await nodes.update(ctx, remote, { builds: 'only' });
		const app = deploy(ctx, project.id, env.id);
		built(ctx, remote, app.id, 'sha256:abc');
		expect(app.row()).toMatchObject({
			status: 'failed',
			message: "The image didn't reach the image registry, so only the node that built it has it"
		});
	});

	it('wait for the registry before taking builds', async () => {
		const { ctx, local, remote, project, env } = cluster({ features: ['tunnel'] });
		await nodes.update(ctx, remote, { builds: 'only' });
		// no registry: the build happens where it runs
		const app = deploy(ctx, project.id, env.id);
		expect(app.row()).toMatchObject({ status: 'building', nodeId: local, placeAfterBuild: false });
	});
});

describe('nodes that never build', () => {
	it('have their services built on another node, then pulled', async () => {
		const { ctx, local, remote, project, env } = cluster();
		await nodes.update(ctx, remote, { builds: 'never' });
		const app = deploy(ctx, project.id, env.id, { deploy: { node: remote } });
		expect(app.row()).toMatchObject({
			status: 'building',
			nodeId: local,
			buildNode: 'local',
			placeAfterBuild: true
		});
		const image = pushed(app.svc.id);
		built(ctx, local, app.id, image);
		reconcile(ctx.db, ctx.settings);
		expect(app.row()).toMatchObject({ status: 'deploying', nodeId: remote, image });
	});

	it('say so when no other node can build for them', async () => {
		const { ctx, remote, project, env } = cluster({ features: ['tunnel'] });
		await nodes.update(ctx, remote, { builds: 'never' });
		const app = deploy(ctx, project.id, env.id, { deploy: { node: remote } });
		expect(app.row()).toMatchObject({
			status: 'queued',
			message:
				'Waiting for a node that builds: remote leaves building to other nodes (Settings → Builds)'
		});
	});
});

describe('a node short of memory to build', () => {
	it('has its service built next door', () => {
		const { ctx, local, remote, project, env } = cluster({ remoteMb: 2048 });
		// most of the small node is taken
		const big = deploy(
			ctx,
			project.id,
			env.id,
			{ deploy: { node: remote, memoryMb: 1200 } },
			'traefik/whoami'
		);
		expect(big.row()).toMatchObject({ status: 'deploying', nodeId: remote });

		const app = deploy(ctx, project.id, env.id, { deploy: { node: remote, memoryMb: 256 } });
		expect(app.row()).toMatchObject({ status: 'building', nodeId: local, placeAfterBuild: true });
		// the build holds its 4 GB on the node building it, but its service's 256 MB stay on the other
		const other = deploy(ctx, project.id, env.id, { deploy: { memoryMb: 4000 } }, 'redis');
		expect(other.row()).toMatchObject({ status: 'deploying', nodeId: local });
	});
});

describe('pools of build machines', () => {
	it('grow for waiting builds, and only for them', async () => {
		const { ctx, local, project, env } = cluster();
		const account = adapters.createAccount(ctx, {
			adapter: 'fake-builders',
			name: 'Lab',
			credentials: { apiToken: FAKE_TOKEN, project: 'lab' }
		});
		const pool = await pools.create(
			ctx,
			{
				name: 'builders',
				account: account.id,
				region: 'fake-1',
				offer: 'small',
				maxNodes: 1,
				builds: 'only'
			},
			'http://tramline.test'
		);
		expect(pool.builds).toBe('only');

		const app = deploy(ctx, project.id, env.id);
		expect(app.row()).toMatchObject({
			status: 'queued',
			message: 'Waiting for a build machine from pool builders'
		});
		await pools.autoscale(ctx.db, testSecrets, ctx.settings, Date.now() + 20_000);
		expect(created).toHaveLength(1);

		const joined = join(ctx.db, created[0]!.install.token, hello(3));
		recordReport(ctx.db, joined.nodeId, { containers: [], revision: null });
		expect(nodes.list(ctx).find((n) => n.id === joined.nodeId)!.builds).toBe('only');
		await expect(nodes.update(ctx, joined.nodeId, { builds: 'any' })).rejects.toThrow(
			/a pool's machine/
		);
		reconcile(ctx.db, ctx.settings);
		expect(app.row()).toMatchObject({ status: 'building', nodeId: joined.nodeId });

		built(ctx, joined.nodeId, app.id, pushed(app.svc.id));
		reconcile(ctx.db, ctx.settings);
		expect(app.row()).toMatchObject({ status: 'deploying', nodeId: local });

		// the pool becomes an ordinary one
		await pools.update(ctx, pool.id, { builds: 'any' });
		expect(nodes.list(ctx).find((n) => n.id === joined.nodeId)!.builds).toBe('any');
	});
});
