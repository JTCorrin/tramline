import { reservedPort, ServiceConfigPatch, type PublicPort } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { container, deployment, installAdmin, node } from '../db/schema';
import { buildDesiredState } from '../nodes/desired';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, recordHello } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as changes from './changes';
import * as deployments from './deployments';
import * as environments from './environments';
import * as projects from './projects';
import * as services from './services';

const ANYONE = ['0.0.0.0/0'];
const open = (port: number, allow = ANYONE): PublicPort => ({ port, target: port, allow });

function setup(features = ['public-ports']) {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = {
		...ctx.settings,
		dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-ports-'))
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
	const add = (publicPorts: PublicPort[], deploy: ServiceConfigPatch['deploy'] = {}) => {
		const svc = services.create(ctx, {
			projectId: project.id,
			kind: 'image',
			source: { type: 'image', image: 'mailserver/docker-mailserver' }
		});
		services.stageConfig(ctx, svc.id, env.id, {
			build: { scan: 'off' },
			deploy: { node: local.id, ...deploy },
			networking: { publicPorts }
		});
		return svc;
	};
	const stage = (id: string, patch: ServiceConfigPatch) =>
		services.stageConfig(ctx, id, env.id, patch);
	const latest = (serviceId: string) =>
		ctx.db
			.select()
			.from(deployment)
			.where(eq(deployment.serviceId, serviceId))
			.all()
			.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
			.at(-1)!;
	const desired = () => buildDesiredState(ctx.db, testSecrets, ctx.settings, local.id).containers;
	const pass = () => reconcile(ctx.db, ctx.settings);
	return { ctx, local, project, env, add, stage, latest, desired, pass };
}

describe('what a public port may be', () => {
	const parse = (publicPorts: unknown[]) =>
		ServiceConfigPatch.safeParse({ networking: { publicPorts } });

	it('refuses ports the machine or Tramline uses', () => {
		for (const port of [22, 80, 443, 3000, 30_500]) {
			expect(parse([open(port)]).error?.issues[0]?.message).toBe(
				`Port ${port} is kept for ${reservedPort(port)}`
			);
		}
		for (const port of [25, 465, 587, 993, 4190]) expect(parse([open(port)]).success).toBe(true);
	});

	it('wants to be told who may connect, by IPv4 address', () => {
		expect(parse([open(993, [])]).success).toBe(false);
		expect(parse([open(993, ['::/0'])]).success).toBe(false);
		expect(parse([open(993, ['mail.example.com'])]).success).toBe(false);
		expect(parse([open(993, ['203.0.113.7', '198.51.100.0/24'])]).success).toBe(true);
		expect(parse([open(993), open(993, ['203.0.113.7'])]).success).toBe(false);
	});
});

describe('who opens public ports', () => {
	it('is install admins only, and so is the machine they open on', () => {
		const { ctx, add, stage, local } = setup();
		const svc = add([open(993)]);
		const plain = add([]);
		ctx.db.delete(installAdmin).where(eq(installAdmin.userId, ctx.userId!)).run();
		expect(() => stage(svc.id, { networking: { publicPorts: [open(25)] } })).toThrow(
			"Only this install's admins can change which ports are open to the internet"
		);
		expect(() => stage(svc.id, { deploy: { node: null } })).toThrow(
			"Only this install's admins can choose the machine public ports open on"
		);
		// everything else about it is still anyone's to change, and so is a pin without ports
		stage(svc.id, { deploy: { node: local.id, memoryMb: 512 }, networking: { port: 80 } });
		stage(plain.id, { deploy: { node: null } });
	});

	it("doesn't copy them to a new environment", () => {
		const { ctx, project, env, add } = setup();
		const svc = add([open(993)]);
		changes.deploy(ctx, env.id);
		const copy = environments.create(ctx, {
			projectId: project.id,
			name: 'staging',
			copyFrom: env.id
		});
		const view = services.getConfig(ctx, svc.id, copy.id);
		expect(view.effective.networking.publicPorts).toEqual([]);
		expect(view.effective.source).toMatchObject({ image: 'mailserver/docker-mailserver' });
	});

	it('does not bring them back by rolling back', () => {
		const { ctx, env, add, stage, latest, local } = setup();
		const svc = add([open(25), open(993)]);
		changes.deploy(ctx, env.id);
		const first = latest(svc.id);
		stage(svc.id, { networking: { publicPorts: [open(993, ['203.0.113.7'])] } });
		changes.deploy(ctx, env.id);
		const back = deployments.redeploy(ctx, first.id).id;
		const row = ctx.db.select().from(deployment).where(eq(deployment.id, back)).get()!;
		expect(row.config.networking.publicPorts).toEqual([open(993, ['203.0.113.7'])]);
		expect(row.config.deploy).toMatchObject({ node: local.id, replicas: 1 });
	});
});

describe('deploying public ports', () => {
	it('sends them to the agent, and nothing for services without', () => {
		const { ctx, env, add, desired, pass } = setup();
		const mail = add([open(25), open(993, ['203.0.113.7'])]);
		const plain = add([]);
		const summary = changes.summary(ctx, env.id).changes.flatMap((c) => c.details);
		expect(summary).toContain(
			'public ports: — → 25 to container port 25 for anyone; 993 to container port 993 for 203.0.113.7'
		);
		changes.deploy(ctx, env.id);
		pass();
		const find = (id: string) => desired().find((c) => c.serviceId === id);
		expect(find(mail.id)!.publicPorts).toEqual([open(25), open(993, ['203.0.113.7'])]);
		expect(find(plain.id)).not.toHaveProperty('publicPorts');
	});

	it('refuses what could not work', () => {
		const { ctx, env, add, stage, local } = setup();
		const svc = add([open(993)], { node: null });
		const fails = (message: string) => expect(() => changes.deploy(ctx, env.id)).toThrow(message);
		fails('choose the machine its public ports open on');
		stage(svc.id, { deploy: { node: local.id, replicas: 2 } });
		fails('a service with public ports runs a single replica');
		stage(svc.id, { deploy: { replicas: 1, cronSchedule: '0 * * * *' } });
		fails("a service that runs on a schedule can't have public ports");
		stage(svc.id, { deploy: { cronSchedule: null } });
		// another one wants the same port, on the same machine
		const other = add([open(993)]);
		fails('Port 993 on local is used by');
		stage(other.id, { networking: { publicPorts: [open(995)] } });
		changes.deploy(ctx, env.id);
		// and against one that's running
		stage(other.id, { networking: { publicPorts: [open(993)] } });
		fails('Port 993 on local is used by');
	});

	it('refuses databases, which have a proxy that insists on encryption', () => {
		const { ctx, project, env, local } = setup();
		const db = services.create(ctx, {
			projectId: project.id,
			kind: 'database',
			engine: 'postgres'
		} as Parameters<typeof services.create>[1]);
		services.stageConfig(ctx, db.id, env.id, {
			deploy: { node: local.id },
			networking: { publicPorts: [open(5432)] }
		});
		expect(() => changes.deploy(ctx, env.id)).toThrow("a database can't have public ports");
	});

	it('stops the old version before the new one takes the port', () => {
		const { ctx, local, env, add, stage, latest, desired, pass } = setup();
		const svc = add([open(993)]);
		changes.deploy(ctx, env.id);
		pass();
		const first = latest(svc.id);
		const running = (id: string) => {
			ctx.db
				.insert(container)
				.values({
					name: `tl-${id}-0`,
					nodeId: local.id,
					deploymentId: id,
					replica: 0,
					state: 'running',
					restartCount: 0
				} as typeof container.$inferInsert)
				.run();
		};
		running(first.id);
		pass();
		stage(svc.id, { deploy: { memoryMb: 512 } });
		changes.deploy(ctx, env.id);
		pass();
		const second = latest(svc.id);
		expect(second.id).not.toBe(first.id);
		// neither: the old one is stopping, and still has the port
		expect(desired()).toEqual([]);
		ctx.db.delete(container).where(eq(container.deploymentId, first.id)).run();
		expect(desired().map((c) => c.deploymentId)).toEqual([second.id]);
	});

	it('waits for a port another service is letting go of', () => {
		const { ctx, local, env, add, stage, latest, pass } = setup();
		const old = add([open(993)]);
		changes.deploy(ctx, env.id);
		pass();
		const holding = latest(old.id);
		ctx.db
			.insert(container)
			.values({
				name: `tl-${holding.id}-0`,
				nodeId: local.id,
				deploymentId: holding.id,
				replica: 0,
				state: 'running',
				restartCount: 0
			} as typeof container.$inferInsert)
			.run();
		stage(old.id, { networking: { publicPorts: [] } });
		const next = add([open(993)]);
		changes.deploy(ctx, env.id);
		pass();
		expect(latest(next.id)).toMatchObject({ status: 'queued' });
		expect(latest(next.id).message).toContain('to let go of port 993');
	});

	it('waits for an agent that knows them, and a firewall for a limit', () => {
		const outdated = setup([]);
		const svc = outdated.add([open(993)]);
		changes.deploy(outdated.ctx, outdated.env.id);
		outdated.pass();
		expect(outdated.latest(svc.id).message).toContain("can't open public ports: update it");

		const { ctx, env, local, add, latest, pass } = setup();
		const limited = add([open(993, ['203.0.113.7'])]);
		const anyone = add([open(25)]);
		ctx.db
			.update(node)
			.set({ containment: { state: 'off', detail: null } })
			.where(eq(node.id, local.id))
			.run();
		changes.deploy(ctx, env.id);
		pass();
		expect(latest(limited.id).message).toContain("can't enforce");
		expect(latest(anyone.id).status).toBe('deploying');
	});
});
