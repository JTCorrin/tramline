import type { AgentHello } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deployment, node } from '../db/schema';
import { buildDesiredState, containerName } from '../nodes/desired';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, recordHello, recordReport } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as changes from './changes';
import * as domains from './domains';
import * as environments from './environments';
import * as projects from './projects';
import * as services from './services';

const HOST = 'mail.example.com';

function setup(features: AgentHello['features'] = ['certificates']) {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = {
		...ctx.settings,
		baseDomain: 'apps.example.net',
		publicUrl: 'https://tramline.example.net',
		dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-certs-'))
	};
	const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, local.id, {
		protocol: 1,
		agentVersion: 'test',
		hostname: 'box',
		os: 'linux',
		arch: 'amd64',
		cpus: 4,
		memoryMb: 8192,
		docker: { version: '27.0.0' },
		features
	});
	const project = projects.create(ctx, { name: 'Mail' });
	const env = environments.list(ctx, project.id)[0]!;
	const add = () => {
		const svc = services.create(ctx, {
			projectId: project.id,
			kind: 'image',
			source: { type: 'image', image: 'mailserver' }
		});
		services.stageConfig(ctx, svc.id, env.id, {
			build: { scan: 'off' },
			networking: { certificate: HOST }
		});
		return svc;
	};
	const addDomain = async (serviceId: string, proven = true) => {
		let record = '';
		const added = await domains.add(
			ctx,
			{ serviceId, environmentId: env.id, hostname: HOST },
			async () => []
		);
		record = added.verification.value;
		return proven ? domains.verify(ctx, added.id, async () => [[record]]) : added;
	};
	const desired = () => buildDesiredState(ctx.db, testSecrets, ctx.settings, local.id);
	const run = () => {
		const [dep] = changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		return dep!;
	};
	const report = (certificates?: { host: string; expiresAt: string | null }[]) =>
		recordReport(ctx.db, local.id, { revision: null, containers: [], certificates });
	return { ctx, local, project, env, add, addDomain, desired, run, report };
}

describe("a service's certificate", () => {
	it('is asked for, for its containers, once the domain is proven to be its own', async () => {
		const t = setup();
		const svc = t.add();
		const dep = t.run();
		expect(t.desired()).not.toHaveProperty('certificates');
		const pending = await t.addDomain(svc.id, false);
		expect(t.desired()).not.toHaveProperty('certificates');

		await domains.verify(t.ctx, pending.id, async () => [[pending.verification.value]]);
		expect(t.desired().certificates).toEqual([
			{ host: HOST, containers: [containerName(dep.id, 0)] }
		]);
		// it has no port, so nothing is served there
		expect(t.desired().ingress.routes).toEqual([]);

		await domains.remove(t.ctx, pending.id);
		expect(t.desired()).not.toHaveProperty('certificates');
	});

	it("never goes to a service whose domain it isn't", async () => {
		const t = setup();
		const [owner, other] = [t.add(), t.add()];
		await t.addDomain(owner.id);
		t.run();
		const mine = t.ctx.db
			.select()
			.from(deployment)
			.where(eq(deployment.serviceId, owner.id))
			.get()!;
		expect(t.desired().containers).toHaveLength(2);
		expect(t.desired().certificates).toEqual([
			{ host: HOST, containers: [containerName(mine.id, 0)] }
		]);
		expect(domains.list(t.ctx, other.id, t.env.id)).toEqual([]);
	});

	it('shows when it runs out, or where it is awaited', async () => {
		const t = setup();
		const svc = t.add();
		await t.addDomain(svc.id);
		const shown = () => domains.list(t.ctx, svc.id, t.env.id)[0]!.certificate;
		expect(shown()).toBeNull();
		t.run();
		expect(shown()).toEqual({ expiresAt: null, node: { name: 'local', edge: true } });
		t.report([{ host: HOST, expiresAt: '2027-03-01T00:00:00.000Z' }]);
		expect(shown()!.expiresAt).toBe('2027-03-01T00:00:00.000Z');
		t.report();
		expect(shown()!.expiresAt).toBeNull();
	});

	it('is still in the answer when a domain is checked again', async () => {
		const t = setup();
		const svc = t.add();
		t.run();
		const pending = await t.addDomain(svc.id, false);
		expect(pending.certificate).toMatchObject({ expiresAt: null });
		const checked = await domains.verify(t.ctx, pending.id, async () => [
			[pending.verification.value]
		]);
		expect(checked).toMatchObject({ status: 'verified', certificate: { expiresAt: null } });
	});

	it('waits for an agent that can give it', () => {
		const t = setup([]);
		t.add();
		const dep = t.run();
		const status = () => t.ctx.db.select().from(deployment).where(eq(deployment.id, dep.id)).get()!;
		expect(JSON.stringify(status())).toContain('update the agent on local');
		expect(t.desired().containers).toEqual([]);
		t.ctx.db
			.update(node)
			.set({ info: { ...t.ctx.db.select().from(node).get()!.info!, features: ['certificates'] } })
			.run();
		reconcile(t.ctx.db, t.ctx.settings);
		expect(t.desired().containers).toHaveLength(1);
	});

	it('is refused where it could not be given', () => {
		const t = setup();
		const svc = t.add();
		const stage = (deploy: object) => services.stageConfig(t.ctx, svc.id, t.env.id, { deploy });
		stage({ readOnlyRootFilesystem: true });
		expect(() => changes.deploy(t.ctx, t.env.id)).toThrow('read-only filesystem');
		stage({ readOnlyRootFilesystem: false, cronSchedule: '0 * * * *' });
		expect(() => changes.deploy(t.ctx, t.env.id)).toThrow('on a schedule');
	});

	it('is a change to deploy, and stays behind when the environment is copied', () => {
		const t = setup();
		const svc = t.add();
		expect(JSON.stringify(changes.summary(t.ctx, t.env.id))).toContain(`certificate: — → ${HOST}`);
		t.run();
		const copy = environments.create(t.ctx, {
			projectId: t.project.id,
			name: 'staging',
			copyFrom: t.env.id
		});
		expect(
			services.getConfig(t.ctx, svc.id, copy.id).effective.networking.certificate ?? null
		).toBeNull();
	});
});
