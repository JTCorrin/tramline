import type { AgentHello, ServiceConfigPatch } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as changes from '../domain/changes';
import * as environments from '../domain/environments';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import { cronRun, deployment } from '../db/schema';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import { PRE_DEPLOY_TIMEOUT_MS, runContainerName } from './cron';
import { buildDesiredState, containerName } from './desired';
import { readLogs } from './logs';
import { PRE_DEPLOY_RUNNING, PRE_DEPLOY_WAITING } from './predeploy';
import { reconcile } from './reconciler';
import { ensureLocalNode, recordHello, recordReport } from './registry';

const hello: AgentHello = {
	protocol: 1,
	agentVersion: 'test',
	hostname: 'box',
	os: 'linux',
	arch: 'amd64',
	cpus: 4,
	memoryMb: 8192,
	docker: { version: '27.0.0' },
	features: ['files', 'args', 'volume-handover']
};

type Reported = {
	name: string;
	deploymentId: string;
	state: 'running' | 'exited';
	exitCode?: number;
};

function setup(config: ServiceConfigPatch = {}) {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-pre-')) };
	const { node } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, node.id, hello);
	recordReport(ctx.db, node.id, { containers: [], revision: null });
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const svc = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		source: { type: 'image', image: 'ghcr.io/acme/app:1' },
		name: 'app'
	});
	services.stageConfig(ctx, svc.id, env!.id, {
		build: { scan: 'off' },
		networking: { port: 3000 },
		deploy: { preDeployCommand: 'npm run migrate' },
		...config
	});
	const deploys = () =>
		ctx.db.select().from(deployment).where(eq(deployment.serviceId, svc.id)).all();
	const latest = () => deploys().at(-1)!;
	const runs = () => ctx.db.select().from(cronRun).all();
	const desired = () => buildDesiredState(ctx.db, testSecrets, ctx.settings, node.id).containers;
	/** What the node says is running now. */
	const report = (containers: Reported[]) =>
		recordReport(ctx.db, node.id, {
			revision: null,
			containers: containers.map((c) => ({
				name: c.name,
				deploymentId: c.deploymentId,
				replica: 0,
				state: c.state,
				healthy: null,
				exitCode: c.exitCode ?? null,
				restartCount: 0,
				error: null,
				startedAt: new Date(Date.now() - 10_000).toISOString()
			}))
		});
	const tick = (now = Date.now()) => {
		reconcile(ctx.db, ctx.settings, now);
		reconcile(ctx.db, ctx.settings, now);
	};
	const log = (id: string) =>
		readLogs(ctx.settings.dataDir, id)
			.map((l) => l.line)
			.join('\n');
	const deploy = () => changes.deploy(ctx, env!.id);
	return { ctx, env: env!, svc, deploy, latest, deploys, runs, desired, report, tick, log };
}

describe('the pre-deploy command', () => {
	it('runs once before the replicas, which start only once it has succeeded', () => {
		const { deploy, latest, runs, desired, report, tick } = setup();
		deploy();
		tick();
		const dep = latest();
		expect(dep).toMatchObject({ status: 'deploying', message: PRE_DEPLOY_RUNNING });
		const [run] = runs();
		expect(run).toMatchObject({ trigger: 'predeploy', status: 'running', deploymentId: dep.id });

		// just the command: in a shell, once, without the volume or a port, never restarted
		expect(desired()).toEqual([
			expect.objectContaining({
				name: runContainerName(run!.id),
				deploymentId: dep.id,
				image: 'ghcr.io/acme/app:1',
				command: 'npm run migrate',
				restartPolicy: 'never',
				port: null,
				volumes: [],
				aliases: []
			})
		]);
		// a second pass doesn't start it again
		tick();
		expect(runs()).toHaveLength(1);

		report([
			{ name: runContainerName(run!.id), deploymentId: dep.id, state: 'exited', exitCode: 0 }
		]);
		tick();
		expect(runs()[0]).toMatchObject({ status: 'succeeded', exitCode: 0 });
		// the deploy's own clock starts when the command finished
		expect(latest().message).toBe('Starting');
		expect(latest().startedAt!.getTime()).toBe(runs()[0]!.finishedAt!.getTime());
		expect(desired().map((c) => c.name)).toEqual([containerName(dep.id, 0)]);

		report([{ name: containerName(dep.id, 0), deploymentId: dep.id, state: 'running' }]);
		tick();
		expect(latest().status).toBe('active');
		expect(runs()).toHaveLength(1);
	});

	it('never takes the finished command for a replica that exited', () => {
		// restart policy never: a replica that exits fails the deploy, but the command exiting is fine
		const { deploy, latest, runs, report, tick } = setup({
			deploy: { preDeployCommand: 'npm run migrate', restartPolicy: 'never' }
		});
		deploy();
		tick();
		const dep = latest();
		const command = {
			name: runContainerName(runs()[0]!.id),
			deploymentId: dep.id,
			state: 'exited' as const,
			exitCode: 0
		};
		report([command]);
		tick();
		// the node still lists the finished command beside the new replica for a moment
		report([command, { name: containerName(dep.id, 0), deploymentId: dep.id, state: 'running' }]);
		tick(Date.now() + 10_000);
		expect(latest()).toMatchObject({ status: 'active', message: null });
	});

	it('fails the deploy when it fails, and nothing of it starts', () => {
		const { deploy, latest, runs, desired, report, tick, log } = setup();
		deploy();
		tick();
		const dep = latest();
		report([
			{ name: runContainerName(runs()[0]!.id), deploymentId: dep.id, state: 'exited', exitCode: 3 }
		]);
		tick();
		expect(latest()).toMatchObject({
			status: 'failed',
			message: 'The pre-deploy command failed (exit code 3)'
		});
		expect(desired()).toEqual([]);
		expect(log(dep.id)).toContain('The pre-deploy command failed (exit code 3)');
		expect(log(dep.id)).toContain('Not deployed: the version before keeps running');
	});

	it('keeps the version before running, volume and all, until it has succeeded', () => {
		const { ctx, env, svc, deploy, latest, runs, desired, report, tick } = setup({
			deploy: { preDeployCommand: null },
			volume: { mountPath: '/data' }
		});
		deploy();
		tick();
		const first = latest();
		report([{ name: containerName(first.id, 0), deploymentId: first.id, state: 'running' }]);
		tick();
		expect(latest().status).toBe('active');

		services.stageConfig(ctx, svc.id, env.id, { deploy: { preDeployCommand: 'npm run migrate' } });
		deploy();
		tick();
		const second = latest();
		expect(second.message).toBe(PRE_DEPLOY_RUNNING);
		const run = runs().find((r) => r.deploymentId === second.id)!;
		const running = [
			{ name: containerName(first.id, 0), deploymentId: first.id, state: 'running' as const }
		];
		report([
			...running,
			{ name: runContainerName(run.id), deploymentId: second.id, state: 'running' }
		]);
		tick();
		// the first one still serves, with its volume; the command runs beside it, without
		const names = desired().map((c) => c.name);
		expect(names).toEqual(
			expect.arrayContaining([containerName(first.id, 0), runContainerName(run.id)])
		);
		expect(desired().find((c) => c.name === runContainerName(run.id))!.volumes).toEqual([]);
		expect(
			ctx.db.select().from(deployment).where(eq(deployment.id, first.id)).get()!.message
		).toBeNull();

		// once it has succeeded, the usual swap: the first stops, then the second starts
		report([
			...running,
			{ name: runContainerName(run.id), deploymentId: second.id, state: 'exited', exitCode: 0 }
		]);
		tick();
		expect(desired().map((c) => c.name)).not.toContain(containerName(first.id, 0));
		expect(ctx.db.select().from(deployment).where(eq(deployment.id, first.id)).get()!.message).toBe(
			`Stopping for ${second.id}`
		);
	});

	it('gives up on a command that runs too long', () => {
		const { deploy, latest, runs, tick } = setup();
		deploy();
		tick();
		tick(Date.now() + PRE_DEPLOY_TIMEOUT_MS + 60_000);
		expect(runs()[0]).toMatchObject({ status: 'failed', error: 'Timed out' });
		expect(latest()).toMatchObject({
			status: 'failed',
			message: 'The pre-deploy command failed (Timed out)'
		});
	});

	it('runs one deploy’s command at a time, oldest first', () => {
		const { ctx, env, svc, deploy, deploys, runs, report, tick } = setup();
		deploy();
		tick();
		const [first] = deploys();
		services.stageConfig(ctx, svc.id, env.id, {
			deploy: { preDeployCommand: 'npm run migrate:v2' }
		});
		deploy();
		tick();
		const second = deploys()[1]!;
		// the second waits: two versions' migrations never run at once
		expect(second.message).toBe(PRE_DEPLOY_WAITING);
		expect(runs().map((r) => r.deploymentId)).toEqual([first!.id]);

		report([
			{
				name: runContainerName(runs()[0]!.id),
				deploymentId: first!.id,
				state: 'exited',
				exitCode: 0
			}
		]);
		tick();
		expect(runs().filter((r) => r.status === 'running')).toEqual([
			expect.objectContaining({ deploymentId: second.id, trigger: 'predeploy' })
		]);
	});

	it('stops waiting for the command of a deploy that was removed', () => {
		const { ctx, deploy, latest, runs, tick } = setup();
		deploy();
		tick();
		ctx.db
			.update(deployment)
			.set({ status: 'removed' })
			.where(eq(deployment.id, latest().id))
			.run();
		tick();
		expect(runs()[0]).toMatchObject({
			status: 'failed',
			error: 'Stopped: the deploy didn’t go ahead'
		});
	});

	it('changes nothing for a service without one', () => {
		const { deploy, latest, runs, desired, tick } = setup({ deploy: { preDeployCommand: null } });
		deploy();
		tick();
		expect(runs()).toEqual([]);
		expect(desired().map((c) => c.name)).toEqual([containerName(latest().id, 0)]);
	});
});
