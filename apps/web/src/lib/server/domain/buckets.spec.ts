import { fakeAdapter, FAKE_TOKEN } from '@tramline/adapter-sdk';
import type { AgentHello, AgentReportInput } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAdapter } from '../adapters/registry';
import {
	adapterAccount,
	bucket,
	bucketKey,
	container,
	deployment,
	environment,
	serviceSpend
} from '../db/schema';
import { buildDesiredState, containerName } from '../nodes/desired';
import { redactorFor } from '../nodes/redact';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, recordHello, recordReport } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as adapters from './adapters';
import { bucketInfo, checkStorage, confirmBucketDelete, withBucketKeys } from './buckets/lifecycle';
import {
	PRICES_EVERY_MS,
	PRICES_RETRY_MS,
	RETRY_FIRST_MS,
	runBucketJobs as runKeyJobs,
	runBucketUpkeep,
	USAGE_EVERY_MS
} from './buckets/jobs';
import { accrueSpend, environmentCosts } from '../prices/costs';
import {
	bucketName,
	GARAGE_IMAGE,
	grantOf,
	grantsIn,
	keyMarker,
	parseGrant,
	withKeys
} from './buckets/names';
import * as changes from './changes';
import type { Ctx } from './context';
import * as environments from './environments';
import * as projects from './projects';
import * as services from './services';
import * as variables from './variables';
import { answerBucketRequest, pendingBucketRequests } from '../nodes/bucket-relay';
import { fakeS3Objects } from './buckets/fake-s3-objects';
import { deleteObjects, downloadObject, listObjects, uploadObject } from './buckets/objects';
import { sweepBuckets } from './buckets/lifecycle';
import { BROWSER_KEY, BROWSER_KEY_IDLE_MS } from './buckets/names';

const hello: AgentHello = {
	protocol: 1,
	agentVersion: 'test',
	hostname: 'box',
	os: 'linux',
	arch: 'amd64',
	cpus: 4,
	memoryMb: 8192,
	docker: { version: '27.0.0' },
	features: ['files', 'args', 'buckets', 'bucket-relay']
};

// the fake provider's object storage, on the registry under its own id; `failing` names
// the storage calls that fail until it's cleared
const fake = fakeAdapter();
const failing = new Set<string>();
const storage = fake.adapter.storage!;
const flaky =
	<A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) =>
	async (...args: A) => {
		if (failing.has(name)) throw new Error(`${name} is down`);
		return call(...args);
	};
registerAdapter({
	...fake.adapter,
	meta: { ...fake.adapter.meta, id: 'fake-storage' },
	storage: {
		...storage,
		createBucket: flaky('createBucket', storage.createBucket),
		emptyBucket: flaky('emptyBucket', storage.emptyBucket),
		deleteBucket: flaky('deleteBucket', storage.deleteBucket),
		issueKey: flaky('issueKey', storage.issueKey),
		revokeKey: flaky('revokeKey', storage.revokeKey),
		usage: flaky('usage', storage.usage)
	}
} as never);
// and a provider without object storage
registerAdapter({
	...fakeAdapter().adapter,
	meta: { ...fake.adapter.meta, id: 'fake-compute' },
	storage: undefined
} as never);

/** Both bucket jobs in turn; the scheduler runs each on its own. */
async function runBucketJobs(...args: Parameters<typeof runKeyJobs>) {
	const changed = await runKeyJobs(...args);
	await runBucketUpkeep(...args);
	return changed;
}

/** A project with a self-hosted bucket, Files, and an app that references it. */
function setup() {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = {
		...ctx.settings,
		dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-buckets-'))
	};
	const { node } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, node.id, hello);
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const files = services.create(ctx, { projectId: project.id, kind: 'bucket', name: 'Files' });
	const app = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		source: { type: 'image', image: 'traefik/whoami' },
		name: 'App'
	});
	for (const svc of [files, app]) {
		services.stageConfig(ctx, svc.id, env!.id, { build: { scan: 'off' } });
	}
	variables.stage(ctx, {
		environmentId: env!.id,
		serviceId: app.id,
		set: {
			S3_ENDPOINT: '${{Files.S3_ENDPOINT}}',
			S3_BUCKET: '${{Files.S3_BUCKET}}',
			AWS_ACCESS_KEY_ID: '${{Files.S3_ACCESS_KEY_ID}}',
			AWS_SECRET_ACCESS_KEY: '${{Files.S3_SECRET_ACCESS_KEY}}'
		},
		unset: []
	});
	return { ctx, env: env!, files, app, nodeId: node.id, projectId: project.id };
}

type Setup = ReturnType<typeof setup>;

const depOf = (ctx: Ctx, serviceId: string) =>
	ctx.db.select().from(deployment).where(eq(deployment.serviceId, serviceId)).all().at(-1)!;

const running = (depId: string): AgentReportInput['containers'][number] => ({
	name: containerName(depId, 0),
	deploymentId: depId,
	replica: 0,
	state: 'running',
	healthy: null,
	exitCode: null,
	restartCount: 0,
	error: null,
	startedAt: new Date(Date.now() - 10_000).toISOString()
});

const desired = (s: Setup) => buildDesiredState(s.ctx.db, testSecrets, s.ctx.settings, s.nodeId);

/** Deploys, runs Garage, and has its agent load the keys it's sent. */
async function deployed() {
	const s = setup();
	changes.deploy(s.ctx, s.env.id);
	reconcile(s.ctx.db, s.ctx.settings);
	const garage = depOf(s.ctx, s.files.id);
	const report = (keys: string[], objects: number | null = 0) =>
		recordReport(s.ctx.db, s.nodeId, {
			revision: null,
			containers: [running(garage.id)],
			buckets: [
				{
					container: containerName(garage.id, 0),
					deploymentId: garage.id,
					bucket: bucketName(s.files.id, s.env.id),
					ready: true,
					keys,
					objects,
					bytes: objects === null ? null : objects * 1000,
					error: null
				}
			]
		});
	report([]);
	reconcile(s.ctx.db, s.ctx.settings);
	await runBucketJobs(s.ctx.db, testSecrets);
	const sent = () =>
		desired(s).containers.find((c) => c.deploymentId === garage.id)?.bucket ?? null;
	report(sent()!.keys.map((k) => k.id));
	reconcile(s.ctx.db, s.ctx.settings);
	return { ...s, garage, report, sent };
}

describe('names and stand-ins', () => {
	it("names a bucket from its service and environment's IDs", () => {
		expect(bucketName('svc_01jabcdefghjkmnpqrstvwxyz0', 'env_01jabcdefghjkmnpqrstvwxyz1')).toBe(
			'tl-qrstvwxyz0-qrstvwxyz1'
		);
		expect(bucketName('svc_1', 'env_2')).toMatch(/^tl-[a-z0-9]+-[a-z0-9]+$/);
	});

	it('finds the grants in resolved variables and puts keys in their place', () => {
		const env = {
			ID: keyMarker('svc_b', 'svc_a', 'S3_ACCESS_KEY_ID'),
			URL: `s3://${keyMarker('svc_b', 'svc_a', 'S3_ACCESS_KEY_ID')}:${keyMarker('svc_b', 'svc_a', 'S3_SECRET_ACCESS_KEY')}@x`,
			OTHER: keyMarker('svc_c', 'svc_a', 'S3_SECRET_ACCESS_KEY'),
			PLAIN: 'nothing'
		};
		expect(grantsIn(env)).toEqual([grantOf('svc_b', 'svc_a'), grantOf('svc_c', 'svc_a')]);
		expect(parseGrant(grantOf('svc_b', 'svc_a'))).toEqual({
			bucketServiceId: 'svc_b',
			serviceId: 'svc_a'
		});
		const keyed = withKeys(env, (grant) =>
			grant === grantOf('svc_b', 'svc_a') ? { accessKeyId: 'AK', secretKey: 'SK' } : undefined
		);
		expect(keyed).toEqual({ ID: 'AK', URL: 's3://AK:SK@x', OTHER: '', PLAIN: 'nothing' });
		// nothing to put in: the same object back
		const plain = { A: 'b' };
		expect(withKeys(plain, () => undefined)).toBe(plain);
	});
});

describe('a self-hosted bucket', () => {
	it('is Garage, pinned by digest, with its config file, data on a volume and a secret', () => {
		const { ctx, env, files } = setup();
		const view = services.getConfig(ctx, files.id, env.id);
		expect(files.kind).toBe('bucket');
		expect(view.effective.source).toEqual({ type: 'image', image: GARAGE_IMAGE });
		expect(GARAGE_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
		expect(view.effective.deploy.args).toEqual(['/garage', 'server', '--single-node']);
		expect(view.effective.deploy.files?.[0]?.path).toBe('/etc/garage.toml');
		expect(view.effective.deploy.files?.[0]?.content).toContain('${{GARAGE_RPC_SECRET}}');
		expect(view.effective.volume.mountPath).toBe('/var/lib/garage');
		const vars = variables.list(ctx, { environmentId: env.id, serviceId: files.id });
		expect(vars.map((v) => v.key)).toEqual(['GARAGE_RPC_SECRET']);
	});

	it("gives a service that references it the bucket's address and a key stand-in, kept secret", () => {
		const { ctx, env, files, app } = setup();
		changes.deploy(ctx, env.id);
		const dep = depOf(ctx, app.id);
		const vars = JSON.parse(testSecrets.decrypt(dep.variables)) as Record<string, string>;
		expect(vars.S3_ENDPOINT).toBe('http://files.production.tramline.internal:3900');
		expect(vars.S3_BUCKET).toBe(bucketName(files.id, env.id));
		expect(vars.AWS_ACCESS_KEY_ID).toBe(keyMarker(files.id, app.id, 'S3_ACCESS_KEY_ID'));
		expect(dep.bucketGrants).toEqual([grantOf(files.id, app.id)]);
		expect(dep.sensitiveKeys).toEqual(
			expect.arrayContaining(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'])
		);
		// and the bucket is made in the environment, for the agent to create in Garage
		const row = ctx.db.select().from(bucket).where(eq(bucket.serviceId, files.id)).get();
		expect(row).toMatchObject({ status: 'creating', accountId: null, region: 'garage' });
	});

	it('holds the service back until its key is in Garage, getting credentials first', async () => {
		const s = setup();
		changes.deploy(s.ctx, s.env.id);
		reconcile(s.ctx.db, s.ctx.settings);
		const app = depOf(s.ctx, s.app.id);
		expect(app.status).toBe('queued');
		expect(app.message).toBe('Getting credentials: waiting for a key to Files');
		// Garage itself runs meanwhile
		expect(depOf(s.ctx, s.files.id).status).not.toBe('queued');

		await runBucketJobs(s.ctx.db, testSecrets);
		const garage = depOf(s.ctx, s.files.id);
		const sent = desired(s).containers.find((c) => c.deploymentId === garage.id)!.bucket!;
		expect(sent.name).toBe(bucketName(s.files.id, s.env.id));
		expect(sent.keys).toHaveLength(1);
		expect(sent.keys[0]!.id).toMatch(/^GK[0-9a-f]{24}$/);
		expect(sent.keys[0]!.secret).toMatch(/^[0-9a-f]{64}$/);
		reconcile(s.ctx.db, s.ctx.settings);
		expect(depOf(s.ctx, s.app.id).status).toBe('queued');
	});

	it('starts the service with its own key once Garage has it, and redacts it from logs', async () => {
		const s = await deployed();
		const key = s.sent()!.keys[0]!;
		const app = depOf(s.ctx, s.app.id);
		expect(app.status).toBe('deploying');
		const appContainer = desired(s).containers.find((c) => c.deploymentId === app.id)!;
		expect(appContainer.env.AWS_ACCESS_KEY_ID).toBe(key.id);
		expect(appContainer.env.AWS_SECRET_ACCESS_KEY).toBe(key.secret);
		expect(redactorFor(s.ctx.db, testSecrets, app.id)(`secret ${key.secret}`)).not.toContain(
			key.secret
		);

		const info = bucketInfo(s.ctx, s.files, s.env);
		expect(info).toMatchObject({
			status: 'ready',
			location: { kind: 'self-hosted' },
			encryptedAtRest: false,
			objects: 0,
			keys: [{ service: 'App', status: 'active' }]
		});
		// the secret never leaves through the API
		expect(JSON.stringify(info)).not.toContain(key.secret);
	});

	it('waits for an agent that can run buckets', () => {
		const s = setup();
		recordHello(s.ctx.db, s.nodeId, { ...hello, features: ['files', 'args'] });
		changes.deploy(s.ctx, s.env.id);
		reconcile(s.ctx.db, s.ctx.settings);
		expect(depOf(s.ctx, s.files.id).message).toMatch(
			/^Waiting for a node whose agent can run buckets/
		);
	});

	it('revokes a key once no deployment uses it and its containers are gone', async () => {
		const s = await deployed();
		const app = depOf(s.ctx, s.app.id);
		const keyId = s.sent()!.keys[0]!.id;

		// still running: kept
		s.ctx.db.update(deployment).set({ status: 'removed' }).where(eq(deployment.id, app.id)).run();
		s.ctx.db
			.insert(container)
			.values({
				name: containerName(app.id, 0),
				nodeId: s.nodeId,
				deploymentId: app.id,
				replica: 0,
				state: 'running'
			})
			.run();
		await runBucketJobs(s.ctx.db, testSecrets);
		expect(s.sent()!.keys.map((k) => k.id)).toEqual([keyId]);

		// stopped: revoked, so it's no longer sent to Garage, and gone once Garage drops it
		s.ctx.db.delete(container).where(eq(container.deploymentId, app.id)).run();
		await runBucketJobs(s.ctx.db, testSecrets);
		expect(s.sent()!.keys).toEqual([]);
		expect(s.ctx.db.select().from(bucketKey).get()?.status).toBe('revoking');
		s.report([]);
		expect(s.ctx.db.select().from(bucketKey).all()).toEqual([]);
	});

	it('needs its name typed to delete it while it holds objects', async () => {
		const s = await deployed();
		s.report(
			s.sent()!.keys.map((k) => k.id),
			3
		);
		expect(() => services.remove(s.ctx, s.files.id)).toThrow(
			'Files still has 3 objects, which deleting it deletes too. Type its name to confirm.'
		);
		expect(() => services.remove(s.ctx, s.files.id, 'files')).toThrow(/Type its name/);
		services.remove(s.ctx, s.files.id, 'Files');
		await runBucketJobs(s.ctx.db, testSecrets);
		expect(s.ctx.db.select().from(bucket).all()).toEqual([]);
		expect(s.ctx.db.select().from(bucketKey).all()).toEqual([]);
	});

	it('can be deleted without asking while it has never been made', () => {
		const s = setup();
		expect(() => services.remove(s.ctx, s.files.id)).not.toThrow();
	});

	it('gets a new bucket and Garage secret in a new environment', () => {
		const s = setup();
		changes.deploy(s.ctx, s.env.id);
		const copy = environments.create(s.ctx, {
			projectId: s.projectId,
			name: 'staging',
			copyFrom: s.env.id
		});
		const secret = (environmentId: string) =>
			variables.effectiveVariables(s.ctx.db, testSecrets, environmentId, s.files.id)
				.GARAGE_RPC_SECRET;
		expect(secret(copy.id)).toMatch(/^[0-9a-f]{64}$/);
		expect(secret(copy.id)).not.toBe(secret(s.env.id));
		changes.deploy(s.ctx, copy.id);
		const names = s.ctx.db
			.select({ name: bucket.name })
			.from(bucket)
			.all()
			.map((b) => b.name)
			.sort();
		expect(names).toEqual(
			[bucketName(s.files.id, s.env.id), bucketName(s.files.id, copy.id)].sort()
		);
	});
});

describe('a bucket on a compute account', () => {
	beforeEach(() => failing.clear());

	function onProvider() {
		const ctx = grantInstallAdmin(seedCtx());
		const account = adapters.createAccount(ctx, {
			adapter: 'fake-storage',
			name: 'Fake cloud',
			credentials: { apiToken: FAKE_TOKEN, project: 'lab' }
		});
		const project = projects.create(ctx, { name: 'Shop' });
		const [env] = environments.list(ctx, project.id);
		const files = services.create(ctx, {
			projectId: project.id,
			kind: 'bucket',
			name: 'Files',
			storage: { accountId: account.id, region: 'fake-1' }
		});
		const app = services.create(ctx, {
			projectId: project.id,
			kind: 'image',
			source: { type: 'image', image: 'traefik/whoami' },
			name: 'App'
		});
		services.stageConfig(ctx, app.id, env!.id, { build: { scan: 'off' } });
		variables.stage(ctx, {
			environmentId: env!.id,
			serviceId: app.id,
			set: {
				S3_ENDPOINT: '${{Files.S3_ENDPOINT}}',
				S3_REGION: '${{Files.S3_REGION}}',
				KEY: '${{Files.S3_ACCESS_KEY_ID}}'
			},
			unset: []
		});
		return { ctx, env: env!, files, app, account };
	}

	it('has nothing to run, and only an install admin can put one there', () => {
		const { ctx, env, files, account, app } = onProvider();
		expect(services.getConfig(ctx, files.id, env.id).effective.source).toBeNull();
		// someone else in the organization, who isn't an install admin
		const member = { ...ctx, userId: seedCtx(ctx.db).userId };
		expect(() =>
			services.create(member, {
				projectId: app.projectId,
				kind: 'bucket',
				storage: { accountId: account.id, region: 'fake-1' }
			})
		).toThrow(/install's admins/);
		expect(() =>
			services.create(ctx, {
				projectId: app.projectId,
				kind: 'image',
				storage: { accountId: account.id, region: 'fake-1' }
			})
		).toThrow('Only a bucket has storage');
	});

	it('is made by the provider, which issues each service its own key', async () => {
		const { ctx, env, files, app, account } = onProvider();
		changes.deploy(ctx, env.id);
		const dep = depOf(ctx, app.id);
		const vars = JSON.parse(testSecrets.decrypt(dep.variables)) as Record<string, string>;
		expect(vars.S3_ENDPOINT).toBe('https://fake-1.storage.fake.invalid');
		expect(vars.S3_REGION).toBe('fake-1');

		reconcile(ctx.db, ctx.settings);
		expect(depOf(ctx, app.id).message).toBe('Getting credentials: waiting for a key to Files');
		await runBucketJobs(ctx.db, testSecrets);
		expect(fake.buckets.has(bucketName(files.id, env.id))).toBe(true);
		const key = ctx.db.select().from(bucketKey).get()!;
		expect(key.status).toBe('active');
		expect(key.accessKeyId).toMatch(/^FAKEKEY/);
		expect(key.secretKey).not.toContain('fake-secret');

		expect(bucketInfo(ctx, files, env)).toMatchObject({
			location: { kind: 'account', accountName: 'Fake cloud', region: 'fake-1' },
			encryptedAtRest: true,
			status: 'ready',
			objects: 0
		});
		expect(() => adapters.removeAccount(ctx, account.id)).toThrow(/holds the bucket Files/);

		// gone with its service: key revoked, emptied and deleted at the provider
		services.remove(ctx, files.id, 'Files');
		await runBucketJobs(ctx.db, testSecrets);
		await runBucketJobs(ctx.db, testSecrets);
		expect(fake.buckets.has(bucketName(files.id, env.id))).toBe(false);
		expect(fake.storageCalls.filter((c) => c.startsWith('revoke'))).toHaveLength(1);
		expect(ctx.db.select().from(bucket).all()).toEqual([]);
	});

	it('says why a key is late, and tries again a while after a failure', async () => {
		const { ctx, env, app } = onProvider();
		changes.deploy(ctx, env.id);
		const now = Date.now();

		failing.add('createBucket');
		await runBucketJobs(ctx.db, testSecrets, now);
		expect(ctx.db.select().from(bucket).get()).toMatchObject({
			status: 'failed',
			error: 'createBucket is down'
		});
		failing.clear();
		// too soon to try again
		await runBucketJobs(ctx.db, testSecrets, now + 1000);
		expect(ctx.db.select().from(bucket).get()!.status).toBe('failed');

		failing.add('issueKey');
		reconcile(ctx.db, ctx.settings);
		await runBucketJobs(ctx.db, testSecrets, now + RETRY_FIRST_MS);
		expect(ctx.db.select().from(bucket).get()!.status).toBe('ready');
		const key = ctx.db.select().from(bucketKey).get()!;
		expect(key).toMatchObject({ status: 'failed', error: 'issueKey is down', attempts: 1 });
		reconcile(ctx.db, ctx.settings);
		expect(depOf(ctx, app.id).message).toBe(
			'Getting credentials: waiting for a key to Files (issueKey is down; trying again)'
		);

		failing.clear();
		// backing off: not before its retry time
		await runBucketJobs(ctx.db, testSecrets, now + RETRY_FIRST_MS + 1000);
		expect(ctx.db.select().from(bucketKey).get()!.status).toBe('failed');
		await runBucketJobs(ctx.db, testSecrets, now + 3 * RETRY_FIRST_MS);
		expect(ctx.db.select().from(bucketKey).get()!.status).toBe('active');
	});

	it('counts what it holds every so often', async () => {
		const { ctx, env, files } = onProvider();
		changes.deploy(ctx, env.id);
		const now = Date.now();
		await runBucketJobs(ctx.db, testSecrets, now);
		fake.buckets.get(bucketName(files.id, env.id))!.objects = 4;
		await runBucketJobs(ctx.db, testSecrets, now + 1000);
		expect(ctx.db.select().from(bucket).get()!.objects).toBe(0);
		failing.add('usage');
		await runBucketJobs(ctx.db, testSecrets, now + USAGE_EVERY_MS);
		expect(ctx.db.select().from(bucket).get()!.objects).toBe(0);
		failing.clear();
		await runBucketJobs(ctx.db, testSecrets, now + USAGE_EVERY_MS);
		expect(ctx.db.select().from(bucket).get()!.objects).toBe(4);
		expect(() => services.remove(ctx, files.id)).toThrow(/still has 4 objects/);
	});

	it("keeps its provider's prices, and costs what it holds", async () => {
		const { ctx, env, files } = onProvider();
		changes.deploy(ctx, env.id);
		const now = Date.now();
		fake.storagePrices.current = null;
		await runBucketJobs(ctx.db, testSecrets, now);
		expect(bucketInfo(ctx, files, env).cost).toBeNull();
		expect(environmentCosts(ctx, env.id).services).toContainEqual(
			expect.objectContaining({ serviceId: files.id, monthly: null, storage: true, nodes: [] })
		);

		// asked for again a little later, not on every run
		fake.storagePrices.current = {
			unit: 'GB',
			storedPerUnitMonth: 0.02,
			egressPerUnit: 0.01,
			source: 'https://storage.fake.invalid/pricing'
		};
		fake.buckets.get(bucketName(files.id, env.id))!.bytes = 50e9;
		await runBucketJobs(ctx.db, testSecrets, now + 1000);
		expect(bucketInfo(ctx, files, env).cost).toBeNull();
		await runBucketJobs(ctx.db, testSecrets, now + Math.max(PRICES_RETRY_MS, USAGE_EVERY_MS));
		expect(bucketInfo(ctx, files, env).cost).toMatchObject({
			monthly: 1,
			unit: 'GB',
			storedPerUnitMonth: 0.02,
			base: null,
			estimate: false
		});
		expect(environmentCosts(ctx, env.id)).toMatchObject({ monthly: 1, complete: true });

		// and a day later, prices again
		fake.storagePrices.current = { ...fake.storagePrices.current, storedPerUnitMonth: 0.04 };
		await runBucketJobs(ctx.db, testSecrets, now + PRICES_EVERY_MS / 2);
		expect(bucketInfo(ctx, files, env).cost!.monthly).toBe(1);
		await runBucketJobs(ctx.db, testSecrets, now + PRICES_EVERY_MS * 2);
		expect(bucketInfo(ctx, files, env).cost!.monthly).toBe(2);

		// spend accrues like any service's
		accrueSpend(ctx.db, new Date(now), new Date(now + 5 * 60_000));
		const spend = ctx.db
			.select()
			.from(serviceSpend)
			.where(eq(serviceSpend.serviceId, files.id))
			.get();
		expect(spend!.amount).toBeCloseTo((2 * 5) / 60 / 730, 8);
		fake.storagePrices.current = {
			unit: 'GB',
			storedPerUnitMonth: 0.02,
			egressPerUnit: 0.01,
			source: 'https://storage.fake.invalid/pricing'
		};
	});

	it('keeps trying to revoke keys and delete the bucket when its environment goes', async () => {
		const { ctx, env, files } = onProvider();
		changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		await runBucketJobs(ctx.db, testSecrets);
		const name = bucketName(files.id, env.id);
		expect(ctx.db.select().from(bucketKey).get()!.status).toBe('active');

		ctx.db.delete(environment).where(eq(environment.id, env.id)).run();
		failing.add('revokeKey');
		await runBucketJobs(ctx.db, testSecrets);
		expect(ctx.db.select().from(bucket).get()!.status).toBe('deleting');
		expect(ctx.db.select().from(bucketKey).get()).toMatchObject({
			status: 'revoking',
			error: 'revokeKey is down'
		});
		failing.clear();
		failing.add('deleteBucket');
		await runBucketJobs(ctx.db, testSecrets, Date.now() + RETRY_FIRST_MS);
		expect(ctx.db.select().from(bucketKey).all()).toEqual([]);
		expect(ctx.db.select().from(bucket).get()!.error).toBe('deleteBucket is down');
		failing.clear();
		await runBucketJobs(ctx.db, testSecrets);
		expect(fake.buckets.has(name)).toBe(false);
		expect(ctx.db.select().from(bucket).all()).toEqual([]);
	});

	it('leaves deleting a bucket, which can take long, to the upkeep job', async () => {
		const { ctx, env, files } = onProvider();
		changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		await runBucketJobs(ctx.db, testSecrets);
		const name = bucketName(files.id, env.id);
		ctx.db.delete(environment).where(eq(environment.id, env.id)).run();

		// the job deploys wait on revokes the key, and goes no further
		await runKeyJobs(ctx.db, testSecrets);
		expect(ctx.db.select().from(bucketKey).all()).toEqual([]);
		expect(ctx.db.select().from(bucket).get()!.status).toBe('deleting');
		expect(fake.buckets.has(name)).toBe(true);
		await runBucketUpkeep(ctx.db, testSecrets);
		expect(fake.buckets.has(name)).toBe(false);
	});

	it('fails when its account is gone', async () => {
		const { ctx, env } = onProvider();
		changes.deploy(ctx, env.id);
		ctx.db.update(bucket).set({ accountId: 'acct_gone' }).run();
		await runBucketJobs(ctx.db, testSecrets);
		expect(ctx.db.select().from(bucket).get()).toMatchObject({
			status: 'failed',
			error: "Its compute account (or the account's adapter) is gone"
		});
	});

	it("refuses an account that doesn't exist or has no object storage", () => {
		const { ctx } = onProvider();
		expect(() => checkStorage(ctx, { accountId: 'acct_none', region: 'fake-1' })).toThrow(
			'Account not found'
		);
		const compute = adapters.createAccount(ctx, {
			adapter: 'fake-compute',
			name: 'Compute only',
			credentials: { apiToken: FAKE_TOKEN, project: 'lab' }
		});
		expect(() => checkStorage(ctx, { accountId: compute.id, region: 'fake-1' })).toThrow(
			"Compute only can't make buckets"
		);
		expect(ctx.db.select().from(adapterAccount).all()).toHaveLength(2);
	});
});

// providers that share keys: one per bucket (Lightsail), or the account's one (Hetzner)
const shared = {
	bucket: fakeAdapter({ keyScope: 'bucket' }),
	account: fakeAdapter({ keyScope: 'account' })
};
for (const [scope, provider] of Object.entries(shared)) {
	registerAdapter({
		...provider.adapter,
		meta: { ...provider.adapter.meta, id: `fake-${scope}-keys` }
	} as never);
}

describe.each(['bucket', 'account'] as const)('a bucket whose keys are shared (%s)', (scope) => {
	const provider = shared[scope];

	/** Files, on a provider that shares keys, and App and Worker, which both use it. */
	function sharing() {
		const ctx = grantInstallAdmin(seedCtx());
		const account = adapters.createAccount(ctx, {
			adapter: `fake-${scope}-keys`,
			name: 'Shared keys',
			credentials: { apiToken: FAKE_TOKEN, project: 'lab' }
		});
		const project = projects.create(ctx, { name: 'Shop' });
		const [env] = environments.list(ctx, project.id);
		const files = services.create(ctx, {
			projectId: project.id,
			kind: 'bucket',
			name: 'Files',
			storage: { accountId: account.id, region: 'fake-1' }
		});
		const users = ['App', 'Worker'].map((name) => {
			const svc = services.create(ctx, {
				projectId: project.id,
				kind: 'image',
				source: { type: 'image', image: 'traefik/whoami' },
				name
			});
			services.stageConfig(ctx, svc.id, env!.id, { build: { scan: 'off' } });
			variables.stage(ctx, {
				environmentId: env!.id,
				serviceId: svc.id,
				set: { KEY: '${{Files.S3_ACCESS_KEY_ID}}', SECRET: '${{Files.S3_SECRET_ACCESS_KEY}}' },
				unset: []
			});
			return svc;
		});
		changes.deploy(ctx, env!.id);
		return { ctx, env: env!, files, users };
	}
	const keyOf = (ctx: ReturnType<typeof sharing>['ctx'], serviceId: string) =>
		ctx.db.select().from(bucketKey).where(eq(bucketKey.serviceId, serviceId)).get();
	const calls = (kind: string) => provider.storageCalls.filter((c) => c.startsWith(kind));

	beforeEach(() => {
		provider.storageCalls.length = 0;
	});

	it('gives its services one key, issued once, and says so', async () => {
		const { ctx, env, files, users } = sharing();
		reconcile(ctx.db, ctx.settings);
		await runBucketJobs(ctx.db, testSecrets);
		const name = bucketName(files.id, env.id);
		// an account's key is asked for again each run, in case it was replaced; a bucket's is made once
		expect(new Set(calls('issue'))).toEqual(new Set([`issue ${name} tramline-${name}`]));
		if (scope === 'bucket') expect(calls('issue')).toHaveLength(1);
		const [app, worker] = users.map((u) => keyOf(ctx, u.id)!);
		expect(app).toMatchObject({ status: 'active', providerKeyId: worker!.providerKeyId });
		expect(app!.accessKeyId).toBe(worker!.accessKeyId);
		reconcile(ctx.db, ctx.settings);
		for (const u of users) {
			const vars = withBucketKeys(
				ctx.db,
				testSecrets,
				env.id,
				JSON.parse(testSecrets.decrypt(depOf(ctx, u.id).variables)) as Record<string, string>
			);
			expect(vars.KEY).toBe(app!.accessKeyId);
			expect(vars.SECRET).toBe(testSecrets.decrypt(worker!.secretKey!));
		}
		expect(bucketInfo(ctx, files, env).keyScope).toBe(scope);
	});

	it('revokes the key only once no service uses it', async () => {
		const { ctx, env, files, users } = sharing();
		reconcile(ctx.db, ctx.settings);
		await runBucketJobs(ctx.db, testSecrets);
		const [app, worker] = users.map((u) => keyOf(ctx, u.id)!);

		// App stops using it: its row goes, the key stays for Worker
		ctx.db.update(bucketKey).set({ status: 'revoking' }).where(eq(bucketKey.id, app!.id)).run();
		await runBucketJobs(ctx.db, testSecrets);
		expect(calls('revoke')).toEqual([]);
		expect(keyOf(ctx, users[0]!.id)).toBeUndefined();
		expect(keyOf(ctx, users[1]!.id)!.status).toBe('active');

		// so does Worker: revoked at the provider, once
		ctx.db.update(bucketKey).set({ status: 'revoking' }).where(eq(bucketKey.id, worker!.id)).run();
		failing.clear();
		await runBucketJobs(ctx.db, testSecrets);
		expect(calls('revoke')).toEqual([
			`revoke ${bucketName(files.id, env.id)} ${worker!.providerKeyId}`
		]);
		expect(ctx.db.select().from(bucketKey).all()).toEqual([]);
	});

	it('revokes a key both stopped using in one call, and issues another to the next', async () => {
		const { ctx, env, files, users } = sharing();
		reconcile(ctx.db, ctx.settings);
		await runBucketJobs(ctx.db, testSecrets);
		const first = keyOf(ctx, users[0]!.id)!.providerKeyId;
		ctx.db.update(bucketKey).set({ status: 'revoking' }).run();
		await runBucketJobs(ctx.db, testSecrets);
		expect(calls('revoke')).toEqual([`revoke ${bucketName(files.id, env.id)} ${first}`]);
		expect(ctx.db.select().from(bucketKey).all()).toEqual([]);

		// both deploy again: a key is issued afresh
		reconcile(ctx.db, ctx.settings);
		await runBucketJobs(ctx.db, testSecrets);
		if (scope === 'bucket') expect(calls('issue')).toHaveLength(2);
		expect(keyOf(ctx, users[0]!.id)!.accessKeyId).toBe(keyOf(ctx, users[1]!.id)!.accessKeyId);
	});

	it.runIf(scope === 'account')(
		'gives its services the new key once the account has one',
		async () => {
			const { ctx, users } = sharing();
			reconcile(ctx.db, ctx.settings);
			await runBucketJobs(ctx.db, testSecrets);
			expect(keyOf(ctx, users[0]!.id)!.accessKeyId).toBe('FAKEACCOUNTKEY');

			Object.assign(provider.accountKey, {
				accessKeyId: 'FAKEROTATEDKEY',
				secretAccessKey: 'fake-rotated-secret'
			});
			try {
				expect(await runBucketJobs(ctx.db, testSecrets)).toBe(true);
				for (const u of users) {
					const key = keyOf(ctx, u.id)!;
					expect(key).toMatchObject({ status: 'active', accessKeyId: 'FAKEROTATEDKEY' });
					expect(testSecrets.decrypt(key.secretKey!)).toBe('fake-rotated-secret');
				}
				// nothing more to change
				expect(await runBucketJobs(ctx.db, testSecrets)).toBe(false);
			} finally {
				Object.assign(provider.accountKey, {
					accessKeyId: 'FAKEACCOUNTKEY',
					secretAccessKey: 'fake-account-secret'
				});
			}
		}
	);
});

describe("what Garage's agent reports", () => {
	it('counts only from the node running that Garage, and records its errors', async () => {
		const s = await deployed();
		const garageBucket = bucketName(s.files.id, s.env.id);
		const other = { ...hello, hostname: 'other' };
		recordHello(s.ctx.db, 'node_other', other);
		recordReport(s.ctx.db, 'node_other', {
			revision: null,
			containers: [],
			buckets: [
				{
					container: containerName(s.garage.id, 0),
					deploymentId: s.garage.id,
					bucket: garageBucket,
					ready: true,
					keys: [],
					objects: 99,
					bytes: 1,
					error: null
				}
			]
		});
		expect(s.ctx.db.select().from(bucket).get()!.objects).toBe(0);

		recordReport(s.ctx.db, s.nodeId, {
			revision: null,
			containers: [running(s.garage.id)],
			buckets: [
				{
					container: containerName(s.garage.id, 0),
					deploymentId: s.garage.id,
					bucket: garageBucket,
					ready: false,
					keys: [],
					objects: null,
					bytes: null,
					error: 'listing keys: no quorum'
				},
				{
					container: 'x',
					deploymentId: s.garage.id,
					bucket: 'tl-unknown-bucket',
					ready: true,
					keys: [],
					objects: 1,
					bytes: 1,
					error: null
				}
			]
		});
		expect(s.ctx.db.select().from(bucket).get()).toMatchObject({
			status: 'failed',
			error: 'listing keys: no quorum',
			objects: 0
		});
		// a bucket whose objects were never counted may hold some
		s.ctx.db.update(bucket).set({ status: 'ready', objects: null }).run();
		expect(() => confirmBucketDelete(s.ctx.db, s.files, null)).toThrow(
			'Files may still have objects, which deleting it deletes too. Type its name to confirm.'
		);
		expect(() => bucketInfo(s.ctx, s.app, s.env)).toThrow("App isn't a bucket");
	});
});

describe('the object browser', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	const browserKey = (ctx: Ctx) =>
		ctx.db.select().from(bucketKey).where(eq(bucketKey.serviceId, BROWSER_KEY)).get();
	const credentials = (ctx: Ctx) => {
		const key = browserKey(ctx)!;
		return { accessKeyId: key.accessKeyId!, secretAccessKey: testSecrets.decrypt(key.secretKey!) };
	};

	it("browses a self-hosted bucket through its node's agent, with a key of its own", async () => {
		const s = await deployed();
		const query = { serviceId: s.files.id, environmentId: s.env.id };
		// the first look asks for a key, which Garage loads like a service's
		expect(await listObjects(s.ctx, query)).toMatchObject({
			waiting: 'Loading a key to browse it into Garage',
			objects: []
		});
		await runBucketJobs(s.ctx.db, testSecrets);
		expect(s.sent()!.keys).toHaveLength(2);
		s.report(s.sent()!.keys.map((k) => k.id));
		expect(browserKey(s.ctx)!.status).toBe('active');
		expect(bucketInfo(s.ctx, s.files, s.env).keys.map((k) => k.service)).toContain(
			"Tramline's object browser"
		);

		// the node's agent sends what's signed here to Garage, and posts back what it said
		const garage = fakeS3Objects({
			bucket: bucketName(s.files.id, s.env.id),
			region: 'garage',
			key: credentials(s.ctx),
			pathStyle: true
		});
		const agent = setInterval(async () => {
			for (const request of pendingBucketRequests(s.nodeId)) {
				expect(request).toMatchObject({
					container: containerName(s.garage.id, 0),
					network: `tl-${s.env.id}`,
					port: 3900
				});
				const reply = await garage.send({
					method: request.method,
					url: new URL(`http://${request.headers.host}${request.path}`),
					headers: request.headers,
					body: request.body === null ? null : Buffer.from(request.body, 'base64')
				});
				answerBucketRequest(s.nodeId, request.id, {
					ok: true,
					status: reply.status,
					headers: reply.headers,
					body: reply.body.toString('base64')
				});
			}
		}, 5);
		try {
			await uploadObject(s.ctx, {
				...query,
				key: 'docs/a.txt',
				body: Buffer.from('hello'),
				contentType: 'text/plain'
			});
			expect(await listObjects(s.ctx, query)).toMatchObject({
				prefix: '',
				folders: ['docs/'],
				objects: [],
				waiting: null
			});
			expect(await listObjects(s.ctx, { ...query, prefix: 'docs' })).toMatchObject({
				prefix: 'docs/',
				objects: [{ key: 'docs/a.txt', size: 5 }]
			});
			// bytes, not a link: the node is the only way to it
			const download = await downloadObject(s.ctx, { ...query, key: 'docs/a.txt' });
			expect(download).toMatchObject({ filename: 'a.txt' });
			expect((download as { body: Buffer }).body.toString()).toBe('hello');
			await deleteObjects(s.ctx, { ...query, keys: ['docs/a.txt'] });
			expect(garage.objects.size).toBe(0);
		} finally {
			clearInterval(agent);
		}
	});

	it("says so when the agent couldn't reach Garage, and when it's too old to try", async () => {
		const s = await deployed();
		const query = { serviceId: s.files.id, environmentId: s.env.id };
		await listObjects(s.ctx, query);
		await runBucketJobs(s.ctx.db, testSecrets);
		s.report(s.sent()!.keys.map((k) => k.id));
		const listing = listObjects(s.ctx, query);
		await vi.waitFor(() => expect(pendingBucketRequests(s.nodeId)).toHaveLength(1));
		const [request] = pendingBucketRequests(s.nodeId);
		// another node's answer doesn't count
		expect(answerBucketRequest('node_other', request!.id, { ok: false, error: 'nope' })).toBe(
			false
		);
		answerBucketRequest(s.nodeId, request!.id, { ok: false, error: "Couldn't reach Garage" });
		await expect(listing).rejects.toThrow("Couldn't reach Garage");

		recordHello(s.ctx.db, s.nodeId, { ...hello, features: ['buckets'] });
		await expect(listObjects(s.ctx, query)).rejects.toThrow(/older agent/);
	});

	it('browses a provider bucket straight from here, and downloads from the provider by link', async () => {
		const ctx = grantInstallAdmin(seedCtx());
		const account = adapters.createAccount(ctx, {
			adapter: 'fake-storage',
			name: 'Fake cloud',
			credentials: { apiToken: FAKE_TOKEN, project: 'lab' }
		});
		const project = projects.create(ctx, { name: 'Shop' });
		const [env] = environments.list(ctx, project.id);
		const files = services.create(ctx, {
			projectId: project.id,
			kind: 'bucket',
			name: 'Files',
			storage: { accountId: account.id, region: 'fake-1' }
		});
		changes.deploy(ctx, env!.id);
		const query = { serviceId: files.id, environmentId: env!.id };
		expect((await listObjects(ctx, query)).waiting).toMatch(/isn't made in .* yet/);
		await runBucketJobs(ctx.db, testSecrets);
		expect((await listObjects(ctx, query)).waiting).toBe(
			'Getting a key to browse it from the provider'
		);
		await runBucketJobs(ctx.db, testSecrets);
		expect(browserKey(ctx)!.status).toBe('active');
		const provider = fakeS3Objects({
			bucket: bucketName(files.id, env!.id),
			region: 'fake-1',
			key: credentials(ctx),
			pathStyle: false
		});
		const fetches: string[] = [];
		vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
			fetches.push(url.toString());
			const reply = await provider.send({
				method: init.method as 'GET',
				url,
				headers: init.headers as Record<string, string>,
				body: init.body ? Buffer.from(init.body as Uint8Array) : null
			});
			return new Response(new Uint8Array(reply.body), {
				status: reply.status,
				headers: reply.headers
			});
		});
		await uploadObject(ctx, {
			...query,
			key: 'x.bin',
			body: Buffer.from([1, 2]),
			contentType: 'a/b'
		});
		expect((await listObjects(ctx, query)).objects).toMatchObject([{ key: 'x.bin', size: 2 }]);
		expect(fetches[0]).toMatch(/^https:\/\/tl-[a-z0-9-]+\.fake-1\.storage\.fake\.invalid\/x\.bin$/);
		const link = await downloadObject(ctx, { ...query, key: 'x.bin' });
		expect((link as { url: string }).url).toContain('X-Amz-Signature=');
		// a provider that can't be reached says so
		vi.stubGlobal('fetch', async () => {
			throw new TypeError('fetch failed');
		});
		await expect(listObjects(ctx, query)).rejects.toThrow(
			"Couldn't reach the bucket: fetch failed"
		);
		await expect(
			uploadObject(ctx, {
				...query,
				key: 'big',
				body: Buffer.alloc(9 * 1024 * 1024),
				contentType: 'a/b'
			})
		).rejects.toThrow(/up to 8 MiB/);
	});

	it("won't browse what isn't a bucket, or a bucket that failed or is going", async () => {
		const s = await deployed();
		const query = { serviceId: s.files.id, environmentId: s.env.id };
		await expect(listObjects(s.ctx, { ...query, serviceId: s.app.id })).rejects.toThrow(
			"App isn't a bucket"
		);
		const setStatus = (status: 'failed' | 'deleting') =>
			s.ctx.db
				.update(bucket)
				.set({ status, error: status === 'failed' ? 'quota' : null })
				.where(eq(bucket.serviceId, s.files.id))
				.run();
		setStatus('failed');
		await expect(listObjects(s.ctx, query)).rejects.toThrow('Files failed: quota');
		await expect(
			uploadObject(s.ctx, { ...query, key: 'a', body: Buffer.from(''), contentType: 'a/b' })
		).rejects.toThrow('Files failed');
		setStatus('deleting');
		await expect(deleteObjects(s.ctx, { ...query, keys: ['a'] })).rejects.toThrow(
			'Files is being deleted'
		);
	});

	it("waits for a Garage that isn't running, and won't act until it can", async () => {
		const s = await deployed();
		const query = { serviceId: s.files.id, environmentId: s.env.id };
		await listObjects(s.ctx, query);
		await runBucketJobs(s.ctx.db, testSecrets);
		s.report(s.sent()!.keys.map((k) => k.id));
		s.ctx.db
			.update(deployment)
			.set({ status: 'removed' })
			.where(eq(deployment.id, s.garage.id))
			.run();
		expect((await listObjects(s.ctx, query)).waiting).toBe(
			"Files's Garage isn't running in production"
		);
		await expect(downloadObject(s.ctx, { ...query, key: 'a' })).rejects.toThrow(
			/isn't running in production\. Try again in a moment\./
		);
	});

	it('gives up its key a day after anyone last browsed', async () => {
		const s = await deployed();
		await listObjects(s.ctx, { serviceId: s.files.id, environmentId: s.env.id });
		sweepBuckets(s.ctx.db);
		expect(browserKey(s.ctx)!.status).toBe('pending');
		vi.useFakeTimers({ now: Date.now() + BROWSER_KEY_IDLE_MS + 1000, toFake: ['Date'] });
		sweepBuckets(s.ctx.db);
		// never loaded into Garage: it simply goes
		expect(browserKey(s.ctx)).toBeUndefined();
	});
});
