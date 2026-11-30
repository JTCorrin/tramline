import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Secrets } from '../../crypto';
import type { Db } from '../../db/client';
import { deployment, joinToken, node, nodePool, volume } from '../../db/schema';
import { onNode } from '../../nodes/placement';
import { HOURS_PER_MONTH } from '../../prices/costs';
import type { PlatformSettings } from '../../settings';
import type { Ctx } from '../context';

export type PoolRow = typeof nodePool.$inferSelect;

/** Deployments that hold a place on a node. */
const LIVE = ['building', 'deploying', 'active', 'crashed'] as const;

export const monthly = (row: PoolRow, machines: number) =>
	row.hourly === null ? null : Math.round(row.hourly * HOURS_PER_MONTH * machines * 100) / 100;

/** Its machines, apart from spot ones the provider took back (`reclaimSpot` removes those). */
export function members(db: Db, poolId: string) {
	return db
		.select()
		.from(node)
		.where(and(eq(node.poolId, poolId), isNull(node.reclaimedAt)))
		.orderBy(asc(node.createdAt))
		.all();
}

/** Machines the pool asked for that haven't enrolled (including ones that never will). */
export function pending(db: Db, poolId: string) {
	return db
		.select()
		.from(joinToken)
		.where(and(eq(joinToken.poolId, poolId), isNull(joinToken.usedAt)))
		.all();
}

/** A context for what a pool does by itself, as the person who made it. */
export function poolCtx(db: Db, secrets: Secrets, settings: PlatformSettings, row: PoolRow): Ctx {
	return { db, secrets, settings, userId: row.createdBy ?? 'system', organizationId: '' };
}

export function note(db: Db, id: string, activity: string, now: number) {
	db.update(nodePool)
		.set({ activity, activityAt: new Date(now), error: null, errorAt: null })
		.where(eq(nodePool.id, id))
		.run();
}

export function fail(db: Db, id: string, error: unknown, now: number) {
	const message = error instanceof Error ? error.message : String(error);
	db.update(nodePool)
		.set({ error: message, errorAt: new Date(now) })
		.where(eq(nodePool.id, id))
		.run();
}

/** Deployments on a node, live or about to be. */
export function busy(db: Db, nodeId: string) {
	return !!db
		.select({ id: deployment.id })
		.from(deployment)
		.where(and(onNode(nodeId), inArray(deployment.status, [...LIVE, 'queued'])))
		.get();
}

export function holdsData(db: Db, nodeId: string) {
	return !!db.select({ id: volume.id }).from(volume).where(eq(volume.nodeId, nodeId)).get();
}
