import { fakeAdapter, FAKE_TOKEN } from '@tramline/adapter-sdk';
import type { AgentHello, AgentReportInput } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAdapter } from '../adapters/registry';
import { backup, bucketKey, deployment, service } from '../db/schema';
import { answerBucketRequest, pendingBucketRequests } from '../nodes/bucket-relay';
import { buildDesiredState, containerName } from '../nodes/desired';
import { linkName } from '../nodes/mesh';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, recordHello, recordReport } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as adapters from './adapters';
import * as backups from './backups';
import { fakeS3Objects } from './buckets/fake-s3-objects';
import { runBucketJobs } from './buckets/jobs';
import { bucketInfo, sweepBuckets } from './buckets/lifecycle';
import { BACKUPS_KEY, bucketName } from './buckets/names';
import * as changes from './changes';
import type { Ctx } from './context';
import * as environments from './environments';
import * as projects from './projects';
import * as services from './services';

const hello: AgentHello = {
	protocol: 1,
	agentVersion: 'test',
	hostname: 'box',
	os: 'linux',
	arch: 'arm64',
	cpus: 4,
	memoryMb: 8192,
	docker: { version: '27.0.0' },
	features: ['files', 'args', 'buckets', 'bucket-relay']
};

const fake = fakeAdapter();
registerAdapter({
	...fake.adapter,
	meta: { ...fake.adapter.meta, id: 'fake-storage' }
} as never);

afterEach(() => vi.unstubAllGlobals());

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

const depOf = (ctx: Ctx, serviceId: string) =>
	ctx.db.select().from(deployment).where(eq(deployment.serviceId, serviceId)).all().at(-1)!;

const backupsKey = (ctx: Ctx) =>
	ctx.db.select().from(bucketKey).where(eq(bucketKey.serviceId, BACKUPS_KEY)).all().at(-1);

/** A Postgres and a bucket, Files, deployed on the local node: Garage, or a provider's. */
async function setup(provider = false) {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-bkb-')) };
	const { node } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, node.id, hello);
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const account = provider
		? adapters.createAccount(ctx, {
				adapter: 'fake-storage',
				name: 'Fake cloud',
				credentials: { apiToken: FAKE_TOKEN, project: 'lab' }
			})
		: null;
	const files = services.create(ctx, {
		projectId: project.id,
		kind: 'bucket',
		name: 'Files',
		...(account ? { storage: { accountId: account.id, region: 'fake-1' } } : {})
	});
	const db = services.create(ctx, { projectId: project.id, kind: 'database', engine: 'postgres' });
	for (const svc of [files, db]) {
		services.stageConfig(ctx, svc.id, env!.id, { build: { scan: 'off' } });
	}
	changes.deploy(ctx, env!.id);
	reconcile(ctx.db, ctx.settings);
	const pg = depOf(ctx, db.id);
	const garage = provider ? null : depOf(ctx, files.id);
	const desired = () => buildDesiredState(ctx.db, testSecrets, ctx.settings, node.id);
	/** The agent's report: its containers running, and Garage holding the keys it was sent. */
	const report = () => {
		const keys = garage
			? (desired().containers.find((c) => c.deploymentId === garage.id)?.bucket?.keys ?? [])
			: [];
		recordReport(ctx.db, node.id, {
			revision: null,
			containers: [running(pg.id), ...(garage ? [running(garage.id)] : [])],
			buckets: garage
				? [
						{
							container: containerName(garage.id, 0),
							deploymentId: garage.id,
							bucket: bucketName(files.id, env!.id),
							ready: true,
							keys: keys.map((k) => k.id),
							objects: 0,
							bytes: 0,
							error: null
						}
					]
				: []
		});
		reconcile(ctx.db, ctx.settings);
	};
	report();
	await runBucketJobs(ctx.db, testSecrets);
	report();
	const [vol] = backups.listVolumes(ctx, db.id, env!.id);
	return { ctx, node, project, env: env!, files, db, garage, vol: vol!, desired, report };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Has the canvas bucket take the backups, and its key made. */
async function chosen(s: Setup) {
	const storage = backups.saveStorage(s.ctx, {
		canvasBucket: { serviceId: s.files.id, environmentId: s.env.id },
		prefix: 'nightly'
	});
	expect(storage.waiting).toBe("Files's key for backups is being made");
	expect(() => backups.backUp(s.ctx, s.vol.id)).toThrow(
		"Backups can't go to the bucket yet: Files's key for backups is being made"
	);
	await runBucketJobs(s.ctx.db, testSecrets);
	s.report();
	expect(backupsKey(s.ctx)!.status).toBe('active');
}

/** Stands in for the Garage node's agent: answers object browser requests from `garage`. */
function agentFor(s: Setup, garage: ReturnType<typeof fakeS3Objects>) {
	const timer = setInterval(async () => {
		for (const request of pendingBucketRequests(s.node.id)) {
			const reply = await garage.send({
				method: request.method,
				url: new URL(`http://${request.headers.host}${request.path}`),
				headers: request.headers,
				body: request.body === null ? null : Buffer.from(request.body, 'base64')
			});
			answerBucketRequest(s.node.id, request.id, {
				ok: true,
				status: reply.status,
				headers: reply.headers,
				body: reply.body.toString('base64')
			});
		}
	}, 5);
	return () => clearInterval(timer);
}

describe('a self-hosted canvas bucket as backup storage', () => {
	it('takes backups through the relay on its network, warning when it shares their node', async () => {
		const s = await setup();
		await chosen(s);
		const storage = backups.getStorage(s.ctx)!;
		expect(storage).toMatchObject({
			bucket: bucketName(s.files.id, s.env.id),
			region: 'garage',
			pathStyle: true,
			prefix: 'nightly',
			accessKeyId: '',
			canvasBucket: {
				serviceId: s.files.id,
				environmentId: s.env.id,
				label: 'Shop / Files (production)',
				selfHosted: true
			},
			waiting: null
		});
		expect(storage.endpoint).toMatch(/^http:\/\/[a-z0-9.-]+:3900$/);
		// Garage runs where the database does: its backups would go with the node
		expect(backups.listVolumes(s.ctx, s.db.id, s.env.id)[0]!.backupWarning).toMatch(
			/Files \(production\), whose Garage runs on the same node as this volume/
		);
		expect(bucketInfo(s.ctx, s.files, s.env).keys.map((k) => k.service)).toContain(
			"Tramline's backups"
		);

		const made = backups.backUp(s.ctx, s.vol.id);
		const state = backups.attachBackupUrls(s.ctx.db, testSecrets, s.desired(), s.node.id);
		const [job] = state.backups;
		expect(job!.id).toBe(made.id);
		// signed for the bucket's private name, sent to its Garage from this node's relay
		expect(job!.url).toContain(`${storage.endpoint}/${storage.bucket}/nightly/`);
		expect(job!.via).toEqual({
			network: `tl-${s.env.id}`,
			container: containerName(s.garage!.id, 0),
			port: 3900
		});
		// from another node, through the mesh link to it there
		const elsewhere = backups.attachBackupUrls(s.ctx.db, testSecrets, s.desired(), 'node_other');
		expect(elsewhere.backups[0]!.via!.container).toBe(linkName(s.env.id, s.files.id));
		expect(backups.backupNetworks(s.ctx.db, s.node.id)).toEqual([`tl-${s.env.id}`]);
		expect(backups.backupNetworks(s.ctx.db, 'node_other')).toEqual([]);
	});

	it('tests and deletes from the control plane through its node, with the same key', async () => {
		const s = await setup();
		await chosen(s);
		const key = backupsKey(s.ctx)!;
		const garage = fakeS3Objects({
			bucket: bucketName(s.files.id, s.env.id),
			region: 'garage',
			key: { accessKeyId: key.accessKeyId!, secretAccessKey: testSecrets.decrypt(key.secretKey!) },
			pathStyle: true
		});
		const stop = agentFor(s, garage);
		try {
			expect(await backups.testStorage(s.ctx)).toEqual({ ok: true });
			expect(garage.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
				`PUT /${bucketName(s.files.id, s.env.id)}/nightly/tramline/.connection-test`,
				`POST /${bucketName(s.files.id, s.env.id)}/`
			]);
			const made = backups.backUp(s.ctx, s.vol.id);
			const objectKey = s.ctx.db.select().from(backup).where(eq(backup.id, made.id)).get()!
				.objectKey;
			garage.objects.set(objectKey, { body: Buffer.from('sealed'), type: 'a/b' });
			backups.recordJobReports(s.ctx.db, s.node.id, {
				backups: [{ id: made.id, state: 'succeeded', size: 6 }],
				restores: []
			});
			await backups.removeBackup(s.ctx, made.id);
			expect(garage.objects.has(objectKey)).toBe(false);
		} finally {
			stop();
		}
	});

	it("waits for an agent that can relay, and can't be deleted while it holds the backups", async () => {
		const s = await setup();
		await chosen(s);
		// kept while it's the backup storage
		sweepBuckets(s.ctx.db);
		expect(backupsKey(s.ctx)!.status).toBe('active');
		expect(() => services.remove(s.ctx, s.files.id, 'Files')).toThrow(
			"Your organization's backups go to Files"
		);
		expect(() => projects.remove(s.ctx, s.project.id)).toThrow('backups go to Files');
		const staging = environments.create(s.ctx, { projectId: s.project.id, name: 'staging' });
		expect(() => environments.remove(s.ctx, staging.id)).not.toThrow();
		const two = environments.create(s.ctx, { projectId: s.project.id, name: 'two' });
		expect(two).toBeTruthy();
		expect(() => environments.remove(s.ctx, s.env.id)).toThrow('backups go to Files');

		recordHello(s.ctx.db, s.node.id, { ...hello, features: ['buckets'] });
		expect(() => backups.backUp(s.ctx, s.vol.id)).toThrow(/older agent/);
		// nor are scheduled backups taken: they wait for the update
		backups.updateVolume(s.ctx, s.vol.id, { backupSchedule: 'daily' });
		await backups.runBackupSchedules(s.ctx.db, testSecrets, { log: () => {} });
		expect(s.ctx.db.select().from(backup).all()).toEqual([]);

		// another bucket: the key goes, and so can Files
		backups.saveStorage(s.ctx, {
			endpoint: 'https://s3.example.com',
			region: 'eu-west-1',
			bucket: 'acme-backups',
			accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
			secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
		});
		expect(backups.getStorage(s.ctx)!.canvasBucket).toBeNull();
		sweepBuckets(s.ctx.db);
		expect(backupsKey(s.ctx)!.status).toBe('revoking');
		expect(backups.listVolumes(s.ctx, s.db.id, s.env.id)[0]!.backupWarning).toBeNull();
		expect(() => services.remove(s.ctx, s.files.id, 'Files')).not.toThrow();
	});

	it('lists the buckets it could use, and takes only a bucket of this organization', async () => {
		const s = await setup();
		expect(backups.canvasBuckets(s.ctx)).toEqual([
			{
				serviceId: s.files.id,
				environmentId: s.env.id,
				label: 'Shop / Files (production)',
				selfHosted: true
			}
		]);
		expect(() =>
			backups.saveStorage(s.ctx, {
				canvasBucket: { serviceId: s.db.id, environmentId: s.env.id },
				prefix: ''
			})
		).toThrow("isn't a bucket");
		const other = { ...s.ctx, organizationId: 'org_other' };
		expect(() =>
			backups.saveStorage(other, {
				canvasBucket: { serviceId: s.files.id, environmentId: s.env.id },
				prefix: ''
			})
		).toThrow();
		// a bucket gone from under the storage: as if none were set up
		backups.saveStorage(s.ctx, {
			canvasBucket: { serviceId: s.files.id, environmentId: s.env.id },
			prefix: ''
		});
		s.ctx.db.delete(service).where(eq(service.id, s.files.id)).run();
		sweepBuckets(s.ctx.db);
		expect(backups.getStorage(s.ctx)).toBeNull();
		expect(() => backups.backUp(s.ctx, s.vol.id)).toThrow(
			'Set up backup storage in Settings first'
		);
	});
});

describe("a provider's canvas bucket as backup storage", () => {
	it('takes backups straight from the node, and is tested from here', async () => {
		const s = await setup(true);
		await chosen(s);
		const storage = backups.getStorage(s.ctx)!;
		expect(storage.canvasBucket!.selfHosted).toBe(false);
		expect(backups.listVolumes(s.ctx, s.db.id, s.env.id)[0]!.backupWarning).toBeNull();
		backups.backUp(s.ctx, s.vol.id);
		const [job] = backups.attachBackupUrls(s.ctx.db, testSecrets, s.desired(), s.node.id).backups;
		expect(new URL(job!.url!).host).toBe(`${storage.bucket}.${new URL(storage.endpoint).host}`);
		expect(job!.via).toBeNull();
		expect(backups.backupNetworks(s.ctx.db, s.node.id)).toEqual([]);

		const key = backupsKey(s.ctx)!;
		const bucket = fakeS3Objects({
			bucket: storage.bucket,
			region: 'fake-1',
			key: { accessKeyId: key.accessKeyId!, secretAccessKey: testSecrets.decrypt(key.secretKey!) },
			pathStyle: false
		});
		vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
			const reply = await bucket.send({
				method: init.method as 'GET',
				url,
				headers: init.headers as Record<string, string>,
				body: init.body ? Buffer.from(init.body as Uint8Array) : null
			});
			return new Response(new Uint8Array(reply.body), { status: reply.status });
		});
		expect(await backups.testStorage(s.ctx)).toEqual({ ok: true });
		expect(bucket.requests).toHaveLength(2);
	});
});
