import { and, eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deployment } from '../db/schema';
import * as changes from '../domain/changes';
import * as environments from '../domain/environments';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import * as variables from '../domain/variables';
import { seedCtx } from '../testing';
import * as templates from './index';

const DIGEST = `sha256:${'b'.repeat(64)}`;
const API_KEY = 'k'.repeat(32);
const SMTP_PASS = 'smtp-password-that-stays-here';

/**
 * A project with an API on Postgres, a worker that never ran and a service
 * built from a repository; secrets sealed, shared variables referenced.
 */
function setup() {
	const ctx = seedCtx();
	ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-own-')) };
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const db = services.create(ctx, {
		projectId: project.id,
		kind: 'database',
		engine: 'postgres',
		name: 'Postgres'
	});
	const api = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		name: 'API_Server',
		source: { type: 'image', image: 'acme/api:1.4' },
		position: { x: 400, y: 100 }
	});
	const worker = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		name: 'worker',
		source: { type: 'image', image: 'acme/worker:2' }
	});
	services.create(ctx, {
		projectId: project.id,
		kind: 'repo',
		name: 'site',
		source: {
			type: 'repo',
			repo: 'https://github.com/acme/site',
			branch: 'main',
			rootDirectory: '/'
		}
	});
	services.stageConfig(ctx, api.id, env!.id, {
		networking: { port: 8080, publicDomain: true },
		deploy: { dependsOn: ['Postgres'], node: null, memoryMb: 512 }
	});
	variables.stage(ctx, {
		environmentId: env!.id,
		set: { SITE_URL: 'https://shop.example', SMTP_PASS },
		unset: [],
		seal: ['SMTP_PASS']
	});
	variables.stage(ctx, {
		environmentId: env!.id,
		serviceId: api.id,
		set: {
			DATABASE_URL: '${{ Postgres.DATABASE_URL }}',
			SITE: '${{ shared.SITE_URL }}',
			MAIL: 'smtp://mailer:${{ shared.SMTP_PASS }}@mail.example',
			API_KEY,
			LOG_LEVEL: 'info'
		},
		unset: [],
		seal: ['API_KEY']
	});
	changes.deploy(ctx, env!.id);
	// what the agents saw when they pulled the images
	const pin = (serviceId: string, image: string) =>
		ctx.db
			.update(deployment)
			.set({ resolvedImage: image })
			.where(and(eq(deployment.serviceId, serviceId), eq(deployment.environmentId, env!.id)))
			.run();
	pin(db.id, `docker.io/library/postgres@${DIGEST}`);
	pin(api.id, `acme/api@${DIGEST}`);
	return { ctx, project, env: env!, db, api, worker };
}

const naming = { id: 'shop-stack', name: 'Shop stack', tagline: 'Our API on Postgres' };

describe('exporting an environment as a template', () => {
	it('pins images to what ran, rewrites references and leaves sealed values behind', () => {
		const { ctx, env, db } = setup();
		const { template, leftOut, notes, saved } = templates.exportEnvironment(ctx, env.id, naming);
		expect(saved).toBeNull();
		expect(template).toMatchObject({ id: 'shop-stack', version: 1, name: 'Shop stack' });

		expect(template.services.map((s) => s.key)).toEqual(['postgres', 'api-server']);
		const [pg, api] = template.services;
		expect(pg).toMatchObject({
			database: 'postgres',
			image: expect.stringMatching(/^postgres:[^@]+@sha256:b{64}$/)
		});
		expect(api).toMatchObject({
			image: `acme/api:1.4@${DIGEST}`,
			config: {
				networking: { port: 8080, publicDomain: true },
				deploy: { dependsOn: ['postgres'], memoryMb: 512 }
			}
		});
		expect(api!.config.deploy).not.toHaveProperty('node');
		expect(api!.position).toEqual({ x: 400 - pg!.position.x - 0, y: 100 - pg!.position.y - 0 });

		expect(api!.variables).toMatchObject({
			DATABASE_URL: '${{ postgres.DATABASE_URL }}',
			SITE: '${{ answers.SITE_URL }}',
			MAIL: 'smtp://mailer:${{ answers.SMTP_PASS }}@mail.example',
			LOG_LEVEL: 'info',
			API_KEY: { generate: 'secret', length: 32, sealed: true }
		});
		// the database's password isn't sealed, but it's a credential: it's made new too
		expect(pg!.variables).toMatchObject({
			POSTGRES_PASSWORD: { generate: 'secret', sealed: true },
			PGPASSWORD: '${{POSTGRES_PASSWORD}}',
			PGUSER: 'postgres'
		});

		expect(template.questions).toHaveLength(2);
		expect(template.questions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					key: 'SITE_URL',
					default: 'https://shop.example',
					required: false,
					secret: false
				}),
				expect.objectContaining({ key: 'SMTP_PASS', required: true, secret: true })
			])
		);
		expect(template.questions.find((q) => q.key === 'SMTP_PASS')).not.toHaveProperty('default');

		expect(leftOut).toEqual([
			{ service: 'worker', reason: expect.stringMatching(/hasn’t run here/i) },
			{ service: 'site', reason: expect.stringMatching(/repository/) }
		]);
		expect(notes.join('\n')).toMatch(/API_Server\.API_KEY was sealed/);
		expect(notes.join('\n')).toMatch(/Volumes come empty/);

		// nothing sealed leaves the environment
		const json = JSON.stringify(template);
		const pgPassword = variables
			.list(ctx, { environmentId: env.id, serviceId: db.id })
			.find((v) => v.key === 'POSTGRES_PASSWORD')!.value;
		expect(pgPassword).toBeTruthy();
		expect(json).not.toContain(pgPassword);
		expect(json).not.toContain(API_KEY);
		expect(json).not.toContain(SMTP_PASS);
	});

	it('says so when nothing here could go in a template', () => {
		const ctx = seedCtx();
		const project = projects.create(ctx, { name: 'Empty' });
		const [env] = environments.list(ctx, project.id);
		expect(() => templates.exportEnvironment(ctx, env!.id, naming)).toThrow(/Nothing here/);
	});

	it("only exports an organization's own environments", () => {
		const { env } = setup();
		expect(() => templates.exportEnvironment(seedCtx(), env.id, naming)).toThrow(/not found/i);
	});
});

describe("an organization's own templates", () => {
	it('are saved from an environment, listed after the gallery and installed like any other', () => {
		const { ctx, env } = setup();
		const res = templates.exportEnvironment(ctx, env.id, { ...naming, save: true });
		expect(res.saved).toEqual({ version: 1 });

		const listed = templates.list(ctx);
		expect(listed.at(-1)).toMatchObject({
			id: 'shop-stack',
			source: 'organization',
			name: 'Shop stack'
		});
		expect(listed[0]!.source).toBe('gallery');
		expect(templates.get(ctx, 'shop-stack').services.map((s) => s.key)).toEqual([
			'postgres',
			'api-server'
		]);
		expect(templates.getOwn(ctx, 'shop-stack').services).toHaveLength(2);

		const other = projects.create(ctx, { name: 'Shop 2' });
		const installed = templates.install(ctx, other.id, {
			template: 'shop-stack',
			answers: { SMTP_PASS: 'a-new-password' }
		});
		expect(installed.services.map((s) => s.name)).toEqual(['postgres', 'api-server']);
		const [otherEnv] = environments.list(ctx, other.id);
		const apiVars = Object.fromEntries(
			variables
				.list(ctx, { environmentId: otherEnv!.id, serviceId: installed.services[1]!.id })
				.map((v) => [v.key, v])
		);
		expect(apiVars.SITE!.value).toBe('https://shop.example');
		expect(apiVars.DATABASE_URL!.value).toBe('${{ postgres.DATABASE_URL }}');
		expect(apiVars.API_KEY!.sealed).toBe(true);
	});

	it("can't be seen, installed or deleted by another organization", () => {
		const { ctx, env } = setup();
		templates.exportEnvironment(ctx, env.id, { ...naming, save: true });
		const stranger = seedCtx(ctx.db);
		expect(templates.list(stranger).map((t) => t.id)).not.toContain('shop-stack');
		expect(() => templates.get(stranger, 'shop-stack')).toThrow(/not found/i);
		const theirs = projects.create(stranger, { name: 'Theirs' });
		expect(() => templates.install(stranger, theirs.id, { template: 'shop-stack' })).toThrow(
			/not found/i
		);
		expect(() => templates.removeOwn(stranger, 'shop-stack')).toThrow(/not found/i);
		expect(templates.list(ctx).map((t) => t.id)).toContain('shop-stack');
	});

	it("go a version on when saved again, never take a gallery template's id, and can be deleted", () => {
		const { ctx, env } = setup();
		templates.exportEnvironment(ctx, env.id, { ...naming, save: true });
		const again = templates.exportEnvironment(ctx, env.id, { ...naming, save: true });
		expect(again.saved).toEqual({ version: 2 });
		expect(templates.get(ctx, 'shop-stack').version).toBe(2);

		expect(() =>
			templates.exportEnvironment(ctx, env.id, { ...naming, id: 'supabase', save: true })
		).toThrow(/one of Tramline's own/);
		expect(() => templates.saveOwn(ctx, { ...again.template, id: 'n8n' })).toThrow(
			/one of Tramline's own/
		);
		expect(templates.get(ctx, 'n8n').source).toBe('gallery');

		templates.removeOwn(ctx, 'shop-stack');
		expect(templates.list(ctx).map((t) => t.id)).not.toContain('shop-stack');
		expect(() => templates.removeOwn(ctx, 'shop-stack')).toThrow(/not found/i);
	});

	it('can be uploaded as a tramline.json, checked against the format', () => {
		const ctx = seedCtx();
		const summary = templates.saveOwn(ctx, {
			id: 'whoami',
			version: 3,
			name: 'Whoami',
			tagline: 'Says who it is',
			description: '',
			icon: 'globe',
			services: [
				{
					key: 'web',
					name: 'web',
					image: `traefik/whoami@${DIGEST}`,
					config: { networking: { port: 80 } }
				}
			]
		});
		expect(summary).toMatchObject({ id: 'whoami', version: 3, source: 'organization' });
		expect(() =>
			templates.saveOwn(ctx, {
				id: 'loose',
				version: 1,
				name: 'Loose',
				tagline: 'Unpinned',
				description: '',
				icon: 'globe',
				services: [{ key: 'web', name: 'web', image: 'traefik/whoami:latest' }]
			})
		).toThrow(/Pin the image by digest/);
	});
});
