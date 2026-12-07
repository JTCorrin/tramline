import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Secrets } from '../../crypto';
import type { Db } from '../../db/client';
import { deployment, joinToken, node, nodePool, volume, type PoolSizeRow } from '../../db/schema';
import { onNode } from '../../nodes/placement';
import { HOURS_PER_MONTH } from '../../prices/costs';
import type { PlatformSettings } from '../../settings';
import type { Ctx } from '../context';

export type PoolRow = typeof nodePool.$inferSelect;

/** Deployments that hold a place on a node. */
const LIVE = ['building', 'deploying', 'active', 'crashed'] as const;

const cents = (n: number) => Math.round(n * 100) / 100;

/** The sizes it grows with, cheapest first. */
export function sizesOf(row: PoolRow): PoolSizeRow[] {
	if (row.sizes?.length) return row.sizes;
	const { offer, offerName, vcpus, memoryMb, hourly } = row;
	return [{ offer, offerName, vcpus, memoryMb, gpu: row.gpu ?? null, hourly }];
}

/**
 * Cheapest first, by the price the pool pays; sizes without a price last,
 * then the smaller first.
 */
export function bySize(a: PoolSizeRow, b: PoolSizeRow) {
	return (
		(a.hourly ?? Infinity) - (b.hourly ?? Infinity) ||
		a.memoryMb - b.memoryMb ||
		a.vcpus - b.vcpus ||
		a.offer.localeCompare(b.offer)
	);
}

/**
 * What one of its machines pays an hour, by the size it was made with. A
 * machine whose size the pool no longer grows with counts at the dearest
 * size it has now, so the spend cap errs on the safe side.
 */
function hourlyOf(row: PoolRow, offer: string | null) {
	const sizes = sizesOf(row);
	const size = sizes.find((s) => s.offer === offer) ?? sizes[sizes.length - 1]!;
	return size.hourly;
}

/** Its dearest size's price; null when any size has no price. */
export function dearest(row: PoolRow) {
	const prices = sizesOf(row).map((s) => s.hourly);
	return prices.some((p) => p === null) ? null : Math.max(...(prices as number[]));
}

/**
 * About what its machines (and the ones on their way) cost a month, each at
 * its own size's price; null when one of them has no price.
 */
export function monthlyNow(db: Db, row: PoolRow) {
	const offers = [
		...members(db, row.id).map((n) => n.offer),
		...pending(db, row.id).map((t) => t.offer)
	];
	let total = 0;
	for (const offer of offers) {
		const hourly = hourlyOf(row, offer);
		if (hourly === null) return null;
		total += hourly * HOURS_PER_MONTH;
	}
	return cents(total);
}

/** The most it can cost a month: its maximum, every machine of its dearest size. */
export function monthlyMax(row: PoolRow) {
	const hourly = dearest(row);
	return hourly === null ? null : cents(hourly * HOURS_PER_MONTH * row.maxNodes);
}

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
