import { parseReferences, Template, type AgentHello } from '@tramline/contracts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deployment } from '../db/schema';
import * as changes from '../domain/changes';
import * as environments from '../domain/environments';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import { getStaged } from '../domain/staging';
import * as variables from '../domain/variables';
import { buildDesiredState } from '../nodes/desired';
import { containerName } from '../nodes/names';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, recordHello, recordReport } from '../nodes/registry';
import { seedCtx, testSecrets } from '../testing';
import { convex } from './convex';
import * as templates from './index';

const template = Template.parse(convex);
const serviceMap = new Map(template.services.map((s) => [s.key, s]));
const questions = new Set(template.questions.map((q) => q.key));

function builtins(key: string, crossService: boolean) {
	const s = serviceMap.get(key)!;
	const names = new Set(['TRAMLINE_PRIVATE_DOMAIN']);
	if (s.config.networking?.publicDomain) names.add('TRAMLINE_PUBLIC_DOMAIN');
	if (!crossService) {
		for (const name of [
			'TRAMLINE_SERVICE_NAME',
			'TRAMLINE_SERVICE_ID',
			'TRAMLINE_ENVIRONMENT_NAME'
		]) {
			names.add(name);
		}
		if (s.config.networking?.port) names.add('PORT');
	}
	return names;
}

const stringVariables = (s: (typeof template.services)[number]) =>
	Object.entries(s.variables).filter((e): e is [string, string] => typeof e[1] === 'string');

describe('the Convex template', () => {
	it('parses with pinned digests and expected services', () => {
		expect(template.id).toBe('convex');
		expect([...serviceMap.keys()]).toEqual(['convex', 'site', 'dashboard']);
		for (const s of template.services) {
			expect(s.name).toBe(s.key);
			expect(s.image).toMatch(/@sha256:[0-9a-f]{64}$/);
			expect(s.config.deploy?.restartPolicy).toBe('always');
		}
	});

	it('only refers to variables and builtins that exist', () => {
		const problems: string[] = [];
		for (const s of template.services) {
			for (const [key, value] of stringVariables(s)) {
				for (const ref of parseReferences(value)) {
					const where = `${s.key}.${key} -> ${ref.namespace ?? ''}.${ref.key}`;
					if (ref.namespace === 'answers') {
						if (!questions.has(ref.key)) problems.push(`${where}: no such question`);
						continue;
					}
					const target = ref.namespace ?? s.key;
					const other = serviceMap.get(target);
					if (!other) {
						problems.push(`${where}: no such service`);
						continue;
					}
					if (target === s.key && ref.key === key) problems.push(`${where}: refers to itself`);
					const ok =
						ref.key in other.variables || builtins(target, ref.namespace !== null).has(ref.key);
					if (!ok) problems.push(`${where}: not defined`);
				}
			}
		}
		expect(problems).toEqual([]);
	});

	it('only uses a service’s own variables in its config files', () => {
		const problems: string[] = [];
		for (const s of template.services) {
			for (const file of s.config.deploy?.files ?? []) {
				for (const ref of parseReferences(file.content)) {
					if (ref.namespace !== null) problems.push(`${s.key}:${file.path}: ${ref.namespace}.`);
					else if (!(ref.key in s.variables) && !builtins(s.key, false).has(ref.key)) {
						problems.push(`${s.key}:${file.path}: ${ref.key}`);
					}
				}
			}
		}
		expect(problems).toEqual([]);
	});

	it('exposes convex and site publicly, keeps dashboard private, and fits comfortably on a small node', () => {
		const pub = template.services
			.filter((s) => s.config.networking?.publicDomain)
			.map((s) => s.key);
		expect(pub).toEqual(['convex', 'site']);
		expect(serviceMap.get('dashboard')!.config.networking?.publicDomain).toBe(false);
		expect(serviceMap.get('convex')!.config.volume?.mountPath).toBe('/convex/data');
		const totalMemoryMb = template.services.reduce(
			(sum, s) => sum + (s.config.deploy?.memoryRequestMb ?? 0),
			0
		);
		expect(totalMemoryMb).toBeLessThanOrEqual(768);
	});

	it('installs, reveals the admin key once, seals secrets, and resolves all references & Caddyfile on deploy', () => {
		const ctx = seedCtx();
		ctx.settings = { ...ctx.settings, dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-cvx-')) };
		const project = projects.create(ctx, { name: 'Yoji' });
		const [env] = environments.list(ctx, project.id);
		environments.create(ctx, { projectId: project.id, name: 'staging' });
		const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
		const hello: AgentHello = {
			protocol: 1,
			agentVersion: 'test',
			hostname: 'box',
			os: 'linux',
			arch: 'amd64',
			cpus: 4,
			memoryMb: 4096,
			docker: { version: '27.0.0' },
			features: ['files']
		};
		recordHello(ctx.db, local.id, hello);
		recordReport(ctx.db, local.id, { containers: [], revision: null });

		const result = templates.install(ctx, project.id, {
			template: 'convex',
			answers: { INSTANCE_NAME: 'yoji' }
		});
		expect(result.services.map((s) => s.name)).toEqual(['convex', 'site', 'dashboard']);
		expect(result.secrets).toHaveLength(2);
		expect(result.secrets.map((s) => s.environment).sort()).toEqual(['production', 'staging']);
		const prodSecret = result.secrets.find((s) => s.environment === 'production')!;
		const stagingSecret = result.secrets.find((s) => s.environment === 'staging')!;
		expect(prodSecret).toMatchObject({
			service: 'convex',
			key: 'CONVEX_ADMIN_KEY',
			label: 'Convex admin key'
		});
		expect(prodSecret.value).toMatch(/^yoji\|01[0-9a-f]{72}$/);
		expect(stagingSecret.value).not.toBe(prodSecret.value);

		const convexSvc = result.services.find((s) => s.key === 'convex')!;
		const siteSvc = result.services.find((s) => s.key === 'site')!;
		const dashSvc = result.services.find((s) => s.key === 'dashboard')!;

		// Both INSTANCE_SECRET and CONVEX_ADMIN_KEY are sealed and never listed back in plain text
		const listed = Object.fromEntries(
			variables
				.list(ctx, { environmentId: env!.id, serviceId: convexSvc.id })
				.map((v) => [v.key, v])
		);
		expect(listed.INSTANCE_SECRET).toMatchObject({ sealed: true, value: null });
		expect(listed.CONVEX_ADMIN_KEY).toMatchObject({ sealed: true, value: null });
		expect(listed.INSTANCE_NAME?.value).toBe('yoji');

		const rawSecret = testSecrets.decrypt(
			getStaged(ctx.db, env!.id, convexSvc.id).variables!.set.INSTANCE_SECRET!
		);
		expect(rawSecret).toMatch(/^[0-9a-f]{64}$/);

		// Deploy without image scan and verify desired state resolves cross-service URLs + Caddyfile cleanly
		for (const s of result.services) {
			services.stageConfig(ctx, s.id, env!.id, { build: { scan: 'off' } });
		}
		changes.deploy(ctx, env!.id);
		reconcile(ctx.db, ctx.settings);

		const convexDep = ctx.db
			.select()
			.from(deployment)
			.all()
			.find((d) => d.serviceId === convexSvc.id)!;
		expect(convexDep.nodeId).toBe(local.id);

		// Mark convex running so site and dashboard (dependsOn: ['convex']) start
		recordReport(ctx.db, local.id, {
			revision: null,
			containers: [
				{
					name: containerName(convexDep.id, 0),
					deploymentId: convexDep.id,
					replica: 0,
					state: 'running',
					healthy: true,
					exitCode: null,
					restartCount: 0,
					error: null,
					startedAt: new Date(Date.now() - 10_000).toISOString()
				}
			]
		});
		reconcile(ctx.db, ctx.settings);
		reconcile(ctx.db, ctx.settings);

		const desired = buildDesiredState(ctx.db, testSecrets, ctx.settings, local.id).containers;
		const convexContainer = desired.find((c) => c.serviceId === convexSvc.id)!;
		const siteContainer = desired.find((c) => c.serviceId === siteSvc.id)!;
		const dashContainer = desired.find((c) => c.serviceId === dashSvc.id)!;

		expect(convexContainer.env.CONVEX_CLOUD_ORIGIN).toMatch(/^https:\/\/.+$/);
		expect(convexContainer.env.CONVEX_SITE_ORIGIN).toMatch(/^https:\/\/.+$/);
		expect(convexContainer.env.CONVEX_CLOUD_ORIGIN).not.toBe(
			convexContainer.env.CONVEX_SITE_ORIGIN
		);
		expect(convexContainer.env.CONVEX_ADMIN_KEY).toBe(prodSecret.value);
		expect(dashContainer.env.NEXT_PUBLIC_DEPLOYMENT_URL).toBe(
			convexContainer.env.CONVEX_CLOUD_ORIGIN
		);
		expect(siteContainer.files).toEqual([
			{
				path: '/etc/caddy/Caddyfile',
				content: expect.stringContaining(
					'reverse_proxy http://convex.production.tramline.internal:3210'
				)
			}
		]);
		expect(siteContainer.files![0]!.content).toContain('rewrite * /http{uri}');
	});
});
