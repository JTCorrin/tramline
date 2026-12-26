import { DEFAULT_SERVICE_CONFIG } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { container, cronRun, deployment, serviceMove } from '../db/schema';
import { ensureLocalNode } from '../nodes/registry';
import { seedCtx } from '../testing';
import * as environments from './environments';
import { KEEP_DEPLOYMENTS, KEEP_DEPLOYMENTS_MS, KEEP_RUNS, pruneHistory } from './history';
import * as projects from './projects';
import * as services from './services';

const NOW = Date.parse('2026-06-01T00:00:00Z');
const LONG_AGO = NOW - 2 * KEEP_DEPLOYMENTS_MS;

let ctx: ReturnType<typeof seedCtx>;
let ids: { serviceId: string; environmentId: string };
let nodeId: string;

beforeEach(() => {
	ctx = seedCtx();
	nodeId = ensureLocalNode(ctx.db, mkdtempSync(path.join(tmpdir(), 'tramline-history-'))).node.id;
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const svc = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		source: { type: 'image', image: 'nginx' }
	});
	ids = { serviceId: svc.id, environmentId: env!.id };
});

type Row = typeof deployment.$inferInsert;
/** `count` old deployments, oldest first: `d0`, `d1`, … */
function deploys(count: number, of: (i: number) => Partial<Row> = () => ({})) {
	ctx.db.transaction((tx) => {
		for (let i = 0; i < count; i++) {
			const at = new Date(LONG_AGO + i * 1000);
			tx.insert(deployment)
				.values({
					id: `d${i}`,
					...ids,
					status: 'removed',
					config: DEFAULT_SERVICE_CONFIG,
					variables: '',
					createdAt: at,
					updatedAt: at,
					...of(i)
				})
				.run();
		}
	});
}
const left = () =>
	ctx.db
		.select({ id: deployment.id })
		.from(deployment)
		.all()
		.map((d) => Number(d.id.slice(1)))
		.sort((a, b) => a - b);

describe('forgetting old deployments', () => {
	it('keeps the newest of each service, and says how many went', () => {
		deploys(KEEP_DEPLOYMENTS + 10);
		expect(pruneHistory(ctx.db, NOW)).toEqual({ runs: 0, deployments: 10 });
		expect(left()).toEqual(Array.from({ length: KEEP_DEPLOYMENTS }, (_, i) => i + 10));
		expect(pruneHistory(ctx.db, NOW)).toEqual({ runs: 0, deployments: 0 });
	});

	it('leaves recent ones, whose metrics are still shown', () => {
		deploys(KEEP_DEPLOYMENTS + 10, (i) => (i < 5 ? { updatedAt: new Date(NOW - 1000) } : {}));
		expect(pruneHistory(ctx.db, NOW).deployments).toBe(5);
		expect(left().slice(0, 6)).toEqual([0, 1, 2, 3, 4, 10]);
	});

	it('never removes one that runs, is still reported, is being moved, or could be gone back to', () => {
		deploys(KEEP_DEPLOYMENTS + 10, (i) => ({
			status: i === 0 ? 'active' : i >= 4 ? 'failed' : 'removed',
			...(i === 3 ? { image: 'tramline/api:d3' } : {})
		}));
		ctx.db
			.insert(container)
			.values({ name: 'tl-d1', nodeId, deploymentId: 'd1', replica: 0, state: 'exited' })
			.run();
		ctx.db
			.insert(serviceMove)
			.values({
				id: 'm1',
				organizationId: ctx.organizationId,
				...ids,
				serviceName: 'api',
				environmentName: 'production',
				fromNodeId: nodeId,
				fromNodeName: 'a',
				toNodeId: nodeId,
				toNodeName: 'b',
				kind: 'data',
				status: 'copying',
				sourceDeploymentId: 'd2'
			} as typeof serviceMove.$inferInsert)
			.run();
		expect(pruneHistory(ctx.db, NOW).deployments).toBe(6);
		expect(left().slice(0, 5)).toEqual([0, 1, 2, 3, 10]);
	});

	it('works through a long history a batch at a time', () => {
		deploys(KEEP_DEPLOYMENTS + 130);
		expect(pruneHistory(ctx.db, NOW).deployments).toBe(100);
		expect(pruneHistory(ctx.db, NOW).deployments).toBe(30);
		expect(left()[0]).toBe(130);
	});
});

describe('forgetting old runs', () => {
	function runs(
		count: number,
		of: (i: number) => Partial<typeof cronRun.$inferInsert> = () => ({})
	) {
		ctx.db.transaction((tx) => {
			for (let i = 0; i < count; i++) {
				tx.insert(cronRun)
					.values({
						id: `r${i}`,
						deploymentId: 'd0',
						trigger: 'schedule',
						status: 'succeeded',
						scheduledFor: new Date(LONG_AGO + i * 60_000),
						...of(i)
					})
					.run();
			}
		});
	}
	const has = (id: string) => !!ctx.db.select().from(cronRun).where(eq(cronRun.id, id)).get();

	it('keeps the newest of each kind, the pre-deploy run and any still going', () => {
		deploys(1, () => ({ status: 'active' }));
		runs(KEEP_RUNS + 20, (i) =>
			i === 0 ? { trigger: 'predeploy' } : i === 1 ? { status: 'running' } : {}
		);
		ctx.db
			.insert(cronRun)
			.values({
				id: 'by-hand',
				deploymentId: 'd0',
				trigger: 'manual',
				status: 'failed',
				scheduledFor: new Date(LONG_AGO)
			})
			.run();
		expect(pruneHistory(ctx.db, NOW).runs).toBe(18);
		for (const id of ['r0', 'r1', 'r20', `r${KEEP_RUNS + 19}`, 'by-hand']) {
			expect(has(id), id).toBe(true);
		}
		expect(has('r2')).toBe(false);
		expect(has('r19')).toBe(false);
	});

	it('goes on to deployments once the runs are caught up', () => {
		deploys(KEEP_DEPLOYMENTS + 1);
		runs(KEEP_RUNS + 2_500);
		expect(pruneHistory(ctx.db, NOW)).toEqual({ runs: 2_000, deployments: 0 });
		expect(pruneHistory(ctx.db, NOW)).toEqual({ runs: 500, deployments: 1 });
		expect(ctx.db.select().from(cronRun).all()).toEqual([]);
	});
});
