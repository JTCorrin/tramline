import type { AgentHello } from '@tramline/contracts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as changes from '../domain/changes';
import * as environments from '../domain/environments';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import { deployment } from '../db/schema';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import { buildDesiredState } from './desired';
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
	docker: { version: '27.0.0' }
};

function setup() {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = {
		...ctx.settings,
		dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-args-'))
	};
	const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const add = (deploy: { args?: string[]; startCommand?: string }) => {
		const svc = services.create(ctx, {
			projectId: project.id,
			kind: 'image',
			source: { type: 'image', image: 'supabase/edge-runtime' }
		});
		services.stageConfig(ctx, svc.id, env!.id, { build: { scan: 'off' }, deploy });
		return svc;
	};
	return { ctx, local, env: env!, add };
}

describe('arguments for an image', () => {
	it('waits for an agent that can pass them, then sends them instead of a command', () => {
		const { ctx, local, env, add } = setup();
		const runtime = add({ args: ['start', '--main-service', '/home/deno/main'] });
		const shell = add({ startCommand: 'node server.js' });

		// an agent from before arguments would start the image without them
		recordHello(ctx.db, local.id, { ...hello, features: ['files'] });
		recordReport(ctx.db, local.id, { containers: [], revision: null });
		changes.deploy(ctx, env.id);
		reconcile(ctx.db, ctx.settings);
		const latest = (serviceId: string) =>
			ctx.db
				.select()
				.from(deployment)
				.all()
				.filter((d) => d.serviceId === serviceId)
				.at(-1)!;
		expect(latest(runtime.id)).toMatchObject({
			status: 'queued',
			message:
				"Waiting for a node whose agent can start this service's image with its arguments: update the agent on local"
		});
		// a start command needs nothing new
		expect(latest(shell.id).nodeId).toBe(local.id);

		recordHello(ctx.db, local.id, { ...hello, features: ['files', 'args'] });
		reconcile(ctx.db, ctx.settings);
		expect(latest(runtime.id).nodeId).toBe(local.id);

		const containers = buildDesiredState(ctx.db, testSecrets, ctx.settings, local.id).containers;
		const byService = (id: string) => containers.find((c) => c.serviceId === id)!;
		expect(byService(runtime.id)).toMatchObject({
			args: ['start', '--main-service', '/home/deno/main'],
			command: null
		});
		// others are sent as before, so their spec hashes don't change
		expect(byService(shell.id).command).toBe('node server.js');
		expect(byService(shell.id)).not.toHaveProperty('args');
	});
});
