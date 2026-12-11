import type { CreateNodePool, NodePool, UpdateNodePool } from '@tramline/contracts';
import { CreateNodePool as CreateSchema } from '@tramline/contracts';
import { asc, eq } from 'drizzle-orm';
import { AppError, notFound } from '../api/errors';
import type { Db } from '../db/client';
import {
	adapterAccount,
	environment,
	node,
	nodePool,
	project,
	volume,
	type PoolSizeRow
} from '../db/schema';
import { newId } from '../ids';
import { notifyNodes } from '../nodes/bus';
import { HOURS_PER_MONTH } from '../prices/costs';
import { call, connect, requireAccount } from './adapters';
import { requireInstallAdmin } from './admins';
import type { Ctx } from './context';
import * as environments from './environments';
import { drainNode } from './nodes';
import {
	autoscale,
	ERROR_BACKOFF_MS,
	RECLAIM_CHECK_MS,
	reclaimSpot,
	shrinkRemoving,
	WAITING_MS,
	waitingFor
} from './pools/autoscale';
import {
	bySize,
	members,
	monthlyMax,
	monthlyNow,
	pending,
	sizesOf,
	type PoolRow
} from './pools/helpers';

/**
 * Node pools add machines when work is waiting and remove them when they're
 * idle. Every change goes through the same paths as a person's would: a
 * machine is provisioned like "Add node", and removed like "Remove", so an
 * idle node holding data is never destroyed.
 */
export {
	autoscale,
	ERROR_BACKOFF_MS,
	HOURS_PER_MONTH,
	RECLAIM_CHECK_MS,
	reclaimSpot,
	WAITING_MS,
	waitingFor
};

function toDto(db: Db, row: PoolRow): NodePool {
	const account = db
		.select()
		.from(adapterAccount)
		.where(eq(adapterAccount.id, row.adapterAccountId))
		.get()!;
	const env = row.environmentId
		? db
				.select({ id: environment.id, name: environment.name, project: project.name })
				.from(environment)
				.innerJoin(project, eq(project.id, environment.projectId))
				.where(eq(environment.id, row.environmentId))
				.get()
		: null;
	const nodes = members(db, row.id);
	const waiting = pending(db, row.id).length;
	const now = monthlyNow(db, row);
	const max = monthlyMax(row);
	const sizes = sizesOf(row).map((s) => ({
		id: s.offer,
		name: s.offerName,
		vcpus: s.vcpus,
		memoryMb: s.memoryMb,
		gpu: s.gpu,
		hourly: s.hourly
	}));
	return {
		id: row.id,
		name: row.name,
		account: { id: account.id, name: account.name, adapter: account.adapter },
		region: row.region,
		offer: sizes[0]!,
		sizes,
		spot: row.spot,
		builds: row.builds,
		environment: env ?? null,
		orphaned: row.forEnvironment && !row.environmentId,
		minNodes: row.minNodes,
		maxNodes: row.maxNodes,
		idleMinutes: row.idleMinutes,
		monthlyCap: row.monthlyCap,
		nodes: nodes.map((n) => ({
			id: n.id,
			name: n.name,
			size: sizes.find((s) => s.id === n.offer)?.name ?? null,
			idleSince: n.idleSince?.toISOString() ?? null
		})),
		provisioning: waiting,
		monthly: now === null || max === null ? null : { now, max },
		removing: row.removing,
		error: row.error,
		errorAt: row.errorAt?.toISOString() ?? null,
		activity: row.activity,
		activityAt: row.activityAt?.toISOString() ?? null,
		createdAt: row.createdAt.toISOString()
	};
}

function requirePool(ctx: Ctx, id: string) {
	const row = ctx.db.select().from(nodePool).where(eq(nodePool.id, id)).get();
	if (!row) throw notFound('Node pool');
	return row;
}

function checkLimits(limits: { maxNodes: number; minNodes: number }) {
	if (limits.minNodes > limits.maxNodes) {
		throw new AppError('validation_failed', 'The minimum is more than the maximum');
	}
}

export function list(ctx: Ctx): NodePool[] {
	requireInstallAdmin(ctx, 'see node pools');
	return ctx.db
		.select()
		.from(nodePool)
		.orderBy(asc(nodePool.createdAt))
		.all()
		.map((row) => toDto(ctx.db, row));
}

/**
 * The sizes a pool may grow with, from the account's offers now, cheapest
 * first. They're kept: they decide what fits on its machines, and what it
 * can cost. A pool's sizes either all have GPUs or none do, and a spot
 * pool's all have spot prices.
 */
async function chooseSizes(
	ctx: Ctx,
	account: typeof adapterAccount.$inferSelect,
	region: string,
	ids: string[],
	spot: boolean
): Promise<PoolSizeRow[]> {
	const { adapter, creds } = connect(ctx, account);
	const offers = await call(account, () => adapter.listOffers(creds, region));
	const sizes = [...new Set(ids)].map((id) => {
		const offer = offers.find((o) => o.id === id);
		if (!offer) throw new AppError('validation_failed', `${id} isn't offered in ${region}`);
		if (spot && offer.spotHourly === null) {
			throw new AppError(
				'validation_failed',
				`${account.name} has no spot price for ${offer.name} in ${region}`
			);
		}
		return {
			offer: offer.id,
			offerName: offer.name,
			vcpus: offer.vcpus,
			memoryMb: offer.memoryMb,
			gpu: offer.gpu,
			hourly: spot ? offer.spotHourly : offer.hourly
		};
	});
	if (sizes.some((s) => s.gpu) && sizes.some((s) => !s.gpu)) {
		throw new AppError(
			'validation_failed',
			"A pool's sizes either all have GPUs or none do: make a separate pool for GPU machines"
		);
	}
	return sizes.sort(bySize);
}

/** The pool's columns for its sizes: the cheapest in the columns of old, and all of them. */
const sizeColumns = (sizes: PoolSizeRow[]) => ({
	offer: sizes[0]!.offer,
	offerName: sizes[0]!.offerName,
	vcpus: sizes[0]!.vcpus,
	memoryMb: sizes[0]!.memoryMb,
	gpu: sizes[0]!.gpu,
	hourly: sizes[0]!.hourly,
	sizes
});

/**
 * A pool on an account, in one region, with one or more sizes. It grows with
 * the cheapest of them that fits the work waiting for it.
 */
export async function create(ctx: Ctx, input: CreateNodePool, origin: string): Promise<NodePool> {
	requireInstallAdmin(ctx, 'create node pools');
	const parsed = CreateSchema.parse(input);
	const account = requireAccount(ctx, parsed.account);
	if (
		ctx.db.select({ id: nodePool.id }).from(nodePool).where(eq(nodePool.name, parsed.name)).get()
	) {
		throw new AppError('conflict', `There is already a node pool called ${parsed.name}`);
	}
	if (parsed.environmentId) environments.get(ctx, parsed.environmentId);
	const { adapter } = connect(ctx, account);
	if (adapter.capabilities.inventory === false) {
		throw new AppError(
			'validation_failed',
			`${adapter.meta.name} can't create machines by itself, so it can't back a node pool`
		);
	}
	if (parsed.spot && !adapter.capabilities.spot) {
		throw new AppError('validation_failed', `${adapter.meta.name} doesn't make spot machines`);
	}
	const sizes = await chooseSizes(
		ctx,
		account,
		parsed.region,
		parsed.offers ?? [parsed.offer!],
		parsed.spot
	);
	const row = ctx.db
		.insert(nodePool)
		.values({
			id: newId('nodePool'),
			name: parsed.name,
			adapterAccountId: account.id,
			region: parsed.region,
			...sizeColumns(sizes),
			spot: parsed.spot,
			builds: parsed.builds,
			forEnvironment: !!parsed.environmentId,
			environmentId: parsed.environmentId,
			minNodes: parsed.minNodes,
			maxNodes: parsed.maxNodes,
			idleMinutes: parsed.idleMinutes,
			monthlyCap: parsed.monthlyCap,
			origin: origin.replace(/\/$/, ''),
			createdBy: ctx.userId
		})
		.returning()
		.get();
	notifyNodes();
	return toDto(ctx.db, row);
}

/**
 * Changes a pool's limits, or the sizes it grows with. New sizes are priced
 * from the account's offers now; machines it already has keep their size.
 */
export async function update(ctx: Ctx, id: string, input: UpdateNodePool): Promise<NodePool> {
	requireInstallAdmin(ctx, 'change node pools');
	const row = requirePool(ctx, id);
	const { offers, ...limits } = input;
	checkLimits({ ...row, ...limits });
	const sizes = offers
		? sizeColumns(
				await chooseSizes(
					ctx,
					requireAccount(ctx, row.adapterAccountId),
					row.region,
					offers,
					row.spot
				)
			)
		: {};
	if (offers && row.removing) {
		throw new AppError('conflict', `${row.name} is being removed`);
	}
	ctx.db
		.update(nodePool)
		// new limits get a fresh try at the provider
		.set({ ...limits, ...sizes, error: null, errorAt: null })
		.where(eq(nodePool.id, id))
		.run();
	notifyNodes();
	return toDto(ctx.db, requirePool(ctx, id));
}

/**
 * Removes a pool and destroys its machines. Ones running deployments are
 * drained first: the pool is marked as removing, and the autoscaler destroys
 * each machine once it's empty, then forgets the pool. A machine holding a
 * service's data stops it, as it would stop removing the node.
 */
export async function remove(ctx: Ctx, id: string): Promise<NodePool | null> {
	requireInstallAdmin(ctx, 'remove node pools');
	requirePool(ctx, id);
	const nodes = members(ctx.db, id);
	if (nodes.length) {
		const data = ctx.db
			.select({ node: node.name })
			.from(volume)
			.innerJoin(node, eq(node.id, volume.nodeId))
			.where(eq(node.poolId, id))
			.all();
		if (data.length) {
			throw new AppError(
				'conflict',
				`${[...new Set(data.map((d) => d.node))].join(', ')} ${data.length === 1 ? 'holds' : 'hold'} a service's data. Delete those services or restore them elsewhere first.`
			);
		}
	}
	ctx.db
		.update(nodePool)
		.set({ removing: true, minNodes: 0, maxNodes: 0 })
		.where(eq(nodePool.id, id))
		.run();
	for (const n of nodes) {
		if (!n.draining) drainNode(ctx, n);
	}
	await shrinkRemoving(ctx, requirePool(ctx, id));
	const left = ctx.db.select().from(nodePool).where(eq(nodePool.id, id)).get();
	return left ? toDto(ctx.db, left) : null;
}
