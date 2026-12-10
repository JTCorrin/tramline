import { eq } from 'drizzle-orm';
import type { ScanResult } from '@tramline/contracts';
import { describe, expect, it } from 'vitest';
import { deployment } from '../db/schema';
import { readLogs } from '../nodes/logs';
import { seedCtx } from '../testing';
import * as changes from './changes';
import * as deployments from './deployments';
import * as environments from './environments';
import * as projects from './projects';
import { isBuildTimeVariable } from './reuse-image';
import * as services from './services';
import * as variables from './variables';

const BUILT = 'tramline-built/svc:dep';
const COMMIT = 'a'.repeat(40);
const SCAN: ScanResult = {
	scanner: 'Trivy 0.75.0',
	outcome: 'clean',
	counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
	fixableCritical: 0,
	findings: [],
	error: null,
	scannedAt: '2026-12-10T09:00:00.000Z'
};

/** A repository service, deployed once and built: its image is running. */
function deployed() {
	const ctx = seedCtx();
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const web = services.create(ctx, {
		projectId: project.id,
		kind: 'repo',
		source: {
			type: 'repo',
			repo: 'https://github.com/acme/web',
			branch: 'main',
			rootDirectory: '/'
		}
	});
	const set = (values: Record<string, string>) =>
		variables.stage(ctx, { environmentId: env!.id, serviceId: web.id, set: values, unset: [] });
	set({ DATABASE_URL: 'postgres://one', NEXT_PUBLIC_API: 'https://api.example.com' });
	const [first] = changes.deploy(ctx, env!.id);
	built(first!.id);
	function built(id: string, status: 'active' | 'failed' = 'active') {
		ctx.db
			.update(deployment)
			.set({ status, ...(status === 'active' && { image: BUILT, commit: COMMIT, scan: SCAN }) })
			.where(eq(deployment.id, id))
			.run();
	}
	const apply = () => {
		const [next] = changes.deploy(ctx, env!.id);
		return ctx.db.select().from(deployment).where(eq(deployment.id, next!.id)).get()!;
	};
	return { ctx, env: env!, web, set, apply, built };
}

describe('applying a change to variables alone', () => {
	it('runs the image already built, with its commit and scan', () => {
		const { ctx, set, apply } = deployed();
		set({ DATABASE_URL: 'postgres://two' });
		const next = apply();
		expect(next).toMatchObject({ image: BUILT, commit: COMMIT, scan: SCAN, status: 'queued' });
		expect(
			readLogs(ctx.settings.dataDir, next.id)
				.map((l) => l.line)
				.join('\n')
		).toMatch(/only variables changed, so there's nothing to build/);
	});

	it('builds when a changed variable is one frameworks bake in', () => {
		const { set, apply } = deployed();
		set({ NEXT_PUBLIC_API: 'https://api2.example.com' });
		expect(apply().image).toBeNull();
		expect(
			[
				'NEXT_PUBLIC_X',
				'VITE_X',
				'PUBLIC_X',
				'REACT_APP_X',
				'NUXT_PUBLIC_X',
				'EXPO_PUBLIC_X'
			].every(isBuildTimeVariable)
		).toBe(true);
		expect(isBuildTimeVariable('DATABASE_URL')).toBe(false);
	});

	it('builds when the service asks to, or its build changed, but not for watch paths', () => {
		const one = deployed();
		services.stageConfig(one.ctx, one.web.id, one.env.id, {
			build: { rebuildOnVariableChange: true }
		});
		one.set({ DATABASE_URL: 'postgres://two' });
		expect(one.apply().image).toBeNull();

		const two = deployed();
		services.stageConfig(two.ctx, two.web.id, two.env.id, {
			build: { buildCommand: 'pnpm build' }
		});
		expect(two.apply().image).toBeNull();

		const three = deployed();
		services.stageConfig(three.ctx, three.web.id, three.env.id, {
			build: { watchPaths: ['src/**'] }
		});
		expect(three.apply().image).toBe(BUILT);
	});

	it("builds when pushes don't deploy, or the newest deployment didn't build", () => {
		const one = deployed();
		services.stageConfig(one.ctx, one.web.id, one.env.id, {
			source: {
				type: 'repo',
				repo: 'https://github.com/acme/web',
				branch: 'main',
				rootDirectory: '/',
				autoDeploy: false
			}
		});
		one.set({ DATABASE_URL: 'postgres://two' });
		expect(one.apply().image).toBeNull();

		const two = deployed();
		two.set({ DATABASE_URL: 'postgres://two' });
		const failed = two.apply();
		two.built(failed.id, 'failed');
		two.set({ DATABASE_URL: 'postgres://three' });
		expect(two.apply().image).toBeNull();
	});
});

describe('redeploy', () => {
	it('runs the same image, or builds its commit again when asked', () => {
		const { ctx, env, web } = deployed();
		const [latest] = deployments.list(ctx, { serviceId: web.id, environmentId: env.id });
		const same = deployments.redeploy(ctx, latest!.id);
		const rebuilt = deployments.redeploy(ctx, latest!.id, { rebuild: true });
		const row = (id: string) =>
			ctx.db.select().from(deployment).where(eq(deployment.id, id)).get()!;
		expect(row(same.id)).toMatchObject({ image: BUILT, commit: COMMIT });
		expect(row(rebuilt.id)).toMatchObject({ image: null, commit: COMMIT, scan: null });
	});
});
