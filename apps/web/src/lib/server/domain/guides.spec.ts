import { AGENT_PROTOCOL_VERSION } from '@tramline/contracts';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
	backup,
	backupStorage,
	customDomain,
	deployment,
	drill,
	githubInstallation,
	node,
	volume
} from '../db/schema';
import { newId } from '../ids';
import { seedCtx } from '../testing';
import * as canvas from './canvas';
import * as changes from './changes';
import type { Ctx } from './context';
import * as environments from './environments';
import * as guides from './guides';
import * as projects from './projects';
import * as services from './services';
import * as variables from './variables';

function setup() {
	const ctx = seedCtx();
	const project = projects.create(ctx, { name: 'Shop' });
	const env = environments.list(ctx, project.id)[0]!;
	const add = (guide: string, serviceId?: string) =>
		guides.add(ctx, env.id, { guide, serviceId, position: { x: 0, y: 0 } });
	const image = (name = 'nginx') =>
		services.create(ctx, {
			projectId: project.id,
			kind: 'image',
			source: { type: 'image', image: name }
		});
	const postgres = () =>
		services.create(ctx, { projectId: project.id, kind: 'database', engine: 'postgres' });
	/** The steps done on the only guide there, as the canvas shows them. */
	const done = () =>
		canvas
			.get(ctx, env.id)
			.guides[0]!.steps.filter((step) => step.done)
			.map((step) => step.id);
	return { ctx, project, env, add, image, postgres, done };
}

/** Deploys what's staged, and has the agent report it all running. */
function deployAll(ctx: Ctx, environmentId: string) {
	changes.deploy(ctx, environmentId);
	ctx.db
		.update(deployment)
		.set({ status: 'active' })
		.where(eq(deployment.environmentId, environmentId))
		.run();
}

const suggested = (ctx: Ctx, environmentId: string) =>
	guides
		.list(ctx, environmentId)
		.filter((guide) => guide.suggested)
		.map((guide) => guide.id);

describe('guides on a canvas', () => {
	it('are there once each, and can be moved and removed', () => {
		const { ctx, env, add } = setup();
		const guide = add('backups');
		expect(add('backups').id).toBe(guide.id);

		guides.update(ctx, env.id, guide.id, { position: { x: 40, y: 50 } });
		expect(canvas.get(ctx, env.id).guides).toMatchObject([
			{ guide: 'backups', position: { x: 40, y: 50 } }
		]);
		guides.remove(ctx, env.id, guide.id);
		expect(canvas.get(ctx, env.id).guides).toEqual([]);
	});

	it('go beside what is there when no position is given', () => {
		const { ctx, env, project } = setup();
		services.create(ctx, { projectId: project.id, kind: 'empty', position: { x: 100, y: 70 } });
		const first = guides.add(ctx, env.id, { guide: 'backups' });
		const second = guides.add(ctx, env.id, { guide: 'add-machine' });
		expect(first.position).toEqual({ x: -280, y: 70 });
		expect(second.position).toEqual({ x: -660, y: 70 });
	});

	it('never count as a change to deploy', () => {
		const { ctx, env, add } = setup();
		add('backups');
		expect(changes.summary(ctx, env.id).count).toBe(0);
	});

	it('are out of reach of other organizations', () => {
		const { ctx, env, add } = setup();
		const guide = add('backups');
		const other = seedCtx(ctx.db);
		expect(() => guides.list(other, env.id)).toThrow('not found');
		expect(() => guides.add(other, env.id, { guide: 'backups' })).toThrow('not found');
		expect(() => guides.update(other, env.id, guide.id, {})).toThrow('not found');
		expect(() => guides.remove(other, env.id, guide.id)).toThrow('not found');
		const theirs = projects.create(other, { name: 'Theirs' });
		const theirEnv = environments.list(other, theirs.id)[0]!;
		expect(() => guides.remove(other, theirEnv.id, guide.id)).toThrow('not found');
	});

	it('are about the only service they could be, or the one chosen', () => {
		const { ctx, env, add, image } = setup();
		const one = image();
		const guide = add('custom-domain');
		expect(guide.service).toEqual({ id: one.id, options: [{ id: one.id, name: one.name }] });

		const two = image('redis');
		expect(canvas.get(ctx, env.id).guides[0]!.service!.id).toBeNull();
		const chosen = guides.update(ctx, env.id, guide.id, { serviceId: two.id });
		expect(chosen.service!.id).toBe(two.id);

		services.remove(ctx, two.id);
		expect(canvas.get(ctx, env.id).guides[0]!.service!.id).toBe(one.id);
	});

	it('refuse a service they can’t be about', () => {
		const { ctx, env, add, postgres, image } = setup();
		const db = postgres();
		image();
		const guide = add('custom-domain', db.id);
		expect(guide.service!.options.map((o) => o.id)).not.toContain(db.id);
		expect(() => guides.update(ctx, env.id, guide.id, { serviceId: db.id })).toThrow(
			'can’t be about that service'
		);
	});

	it('let people tick only what Tramline can’t check, and skip what’s optional', () => {
		const { ctx, env, add, done } = setup();
		const guide = add('add-machine');
		const tick = (id: string, ticked = true) =>
			guides.update(ctx, env.id, guide.id, { step: { id, ticked } });
		tick('address');
		tick('use');
		expect(done()).toEqual(['address', 'use']);
		tick('use', false);
		expect(done()).toEqual(['address']);
		expect(() => tick('online')).toThrow('ticks this step itself');
		expect(() => tick('nope')).toThrow('not found');
	});

	it('forget what was ticked when they become about another service', () => {
		const { ctx, env, add, project, done } = setup();
		const repo = (name: string) =>
			services.create(ctx, {
				projectId: project.id,
				kind: 'repo',
				source: {
					type: 'repo',
					repo: `https://github.com/acme/${name}`,
					branch: 'main',
					rootDirectory: '/',
					installationId: null,
					autoDeploy: true
				}
			});
		const [one, two] = [repo('one'), repo('two')];
		const guide = add('deploy-github', one.id);
		guides.update(ctx, env.id, guide.id, { step: { id: 'variables', ticked: true } });
		expect(done()).toEqual(['add', 'variables']);
		guides.update(ctx, env.id, guide.id, { serviceId: two.id });
		expect(done()).toEqual(['add']);
	});
});

describe('what each guide checks', () => {
	it('deploy an app from GitHub', () => {
		const { ctx, env, project, add, done } = setup();
		expect(suggested(ctx, env.id)).toEqual(['deploy-github']);
		const guide = add('deploy-github');
		expect(done()).toEqual([]);

		ctx.db
			.insert(githubInstallation)
			.values({
				id: '1',
				organizationId: ctx.organizationId,
				account: 'acme',
				accountType: 'Organization',
				htmlUrl: 'https://github.com/acme'
			})
			.run();
		expect(done()).toEqual(['connect']);

		const app = services.create(ctx, {
			projectId: project.id,
			kind: 'repo',
			source: {
				type: 'repo',
				repo: 'https://github.com/acme/app',
				branch: 'main',
				rootDirectory: '/',
				installationId: null,
				autoDeploy: true
			}
		});
		expect(done()).toEqual(['connect', 'add']);
		guides.update(ctx, env.id, guide.id, { step: { id: 'variables', ticked: true } });
		deployAll(ctx, env.id);
		expect(done()).toEqual(['connect', 'add', 'variables', 'deploy']);

		// its address isn't live until that's deployed too
		services.stageConfig(ctx, app.id, env.id, { networking: { port: 3000, publicDomain: true } });
		expect(done()).toEqual(['connect', 'add', 'address', 'variables']);
		deployAll(ctx, env.id);
		expect(done()).toHaveLength(5);

		// a later change doesn't undo a finished guide
		services.stageConfig(ctx, app.id, env.id, { networking: { port: 4000 } });
		expect(done()).toHaveLength(5);
	});

	it('add a database and connect it', () => {
		const { ctx, env, add, image, postgres, done } = setup();
		const app = image();
		expect(suggested(ctx, env.id)).toContain('connect-database');
		add('connect-database');
		expect(done()).toEqual(['app']);
		const db = postgres();
		expect(done()).toEqual(['add', 'app']);

		const step = canvas.get(ctx, env.id).guides[0]!.steps.find((s) => s.id === 'variable')!;
		const value = `\${{${db.name}.DATABASE_URL}}`;
		expect(step.body).toContain(value);

		// deployed, but not connected yet
		deployAll(ctx, env.id);
		expect(done()).toEqual(['add', 'app']);
		variables.stage(ctx, {
			environmentId: env.id,
			serviceId: app.id,
			set: { DATABASE_URL: value },
			unset: []
		});
		expect(done()).toEqual(['add', 'app', 'variable']);
		expect(suggested(ctx, env.id)).not.toContain('connect-database');
		deployAll(ctx, env.id);
		expect(done()).toHaveLength(4);
	});

	it('set up backups and test a restore', () => {
		const { ctx, env, add, postgres, done } = setup();
		const db = postgres();
		add('backups');
		expect(done()).toEqual([]);

		ctx.db
			.insert(backupStorage)
			.values({
				organizationId: ctx.organizationId,
				endpoint: 'https://s3.example.com',
				region: 'auto',
				bucket: 'b',
				prefix: '',
				accessKeyId: 'a',
				secretAccessKey: 's',
				pathStyle: true
			})
			.run();
		expect(done()).toEqual(['storage']);

		deployAll(ctx, env.id);
		const where = and(eq(volume.serviceId, db.id), eq(volume.environmentId, env.id));
		if (!ctx.db.select().from(volume).where(where).get()) {
			ctx.db
				.insert(volume)
				.values({ id: newId('volume'), serviceId: db.id, environmentId: env.id })
				.run();
		}
		expect(done()).toEqual(['storage', 'deploy']);
		expect(suggested(ctx, env.id)).toContain('backups');

		const vol = ctx.db
			.update(volume)
			.set({ backupSchedule: 'daily' })
			.where(where)
			.returning()
			.get()!;
		expect(done()).toEqual(['storage', 'deploy', 'schedule']);
		expect(suggested(ctx, env.id)).not.toContain('backups');

		const backupId = newId('backup');
		ctx.db
			.insert(backup)
			.values({
				id: backupId,
				volumeId: vol.id,
				organizationId: ctx.organizationId,
				kind: 'postgres',
				trigger: 'manual',
				status: 'failed',
				objectKey: 'k',
				wrappedKey: 'w'
			})
			.run();
		expect(done()).toEqual(['storage', 'deploy', 'schedule']);
		ctx.db.update(backup).set({ status: 'succeeded' }).run();
		expect(done()).toEqual(['storage', 'deploy', 'schedule', 'backup']);

		ctx.db
			.insert(drill)
			.values({ id: newId('drill'), backupId, status: 'failed' })
			.run();
		expect(done()).toHaveLength(4);
		ctx.db.update(drill).set({ status: 'succeeded' }).run();
		expect(done()).toHaveLength(5);
	});

	it('use your own domain', () => {
		const { ctx, env, add, image, done } = setup();
		const app = image();
		add('custom-domain');
		services.stageConfig(ctx, app.id, env.id, { networking: { port: 80, publicDomain: true } });
		expect(done()).toEqual(['port']);
		deployAll(ctx, env.id);
		expect(done()).toEqual(['port', 'deploy']);
		expect(suggested(ctx, env.id)).toContain('custom-domain');

		const domain = (hostname: string, isPrivate: boolean) =>
			ctx.db
				.insert(customDomain)
				.values({
					id: newId('domain'),
					serviceId: app.id,
					environmentId: env.id,
					hostname,
					token: 't',
					status: 'pending',
					private: isPrivate
				})
				.run();
		// the address Tramline makes to open a private service isn't one of theirs
		domain('app-123.example.com', true);
		expect(done()).toEqual(['port', 'deploy']);
		domain('app.example.com', false);
		expect(done()).toEqual(['port', 'add', 'deploy']);
		ctx.db.update(customDomain).set({ status: 'verified' }).run();
		expect(done()).toHaveLength(4);
		expect(canvas.get(ctx, env.id).guides[0]!.finish).toContain('https://app.example.com');
	});

	it('add a machine', () => {
		const { ctx, add, done } = setup();
		add('add-machine');
		ctx.db.insert(node).values({ id: 'node_local', name: 'local', tokenHash: 'a' }).run();
		expect(done()).toEqual([]);
		ctx.db.insert(node).values({ id: 'node_2', name: 'box', tokenHash: 'b' }).run();
		expect(done()).toEqual(['add']);
		ctx.db
			.update(node)
			.set({
				lastSeenAt: new Date(),
				info: {
					protocol: AGENT_PROTOCOL_VERSION,
					agentVersion: '1',
					hostname: 'box',
					os: 'linux',
					arch: 'x64',
					cpus: 2,
					memoryMb: 2048,
					docker: { version: '28' }
				}
			})
			.where(eq(node.id, 'node_2'))
			.run();
		expect(done()).toEqual(['add', 'online']);

		ctx.settings = { ...ctx.settings, agentUrl: 'https://tramline.example.com' };
		expect(done()).toEqual(['address', 'add', 'online']);
	});
});
