import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import type { Secrets } from '../../crypto';
import type { Db } from '../../db/client';
import {
	adapterAccount,
	deployment,
	joinToken,
	node,
	nodePool,
	publicTunnel,
	type PoolSizeRow
} from '../../db/schema';
import { notifyNodes } from '../../nodes/bus';
import { gpuRequest, offerFits } from '../../nodes/gpus';
import { usableMemoryMb } from '../../nodes/overhead';
import { WAITING_FOR_BUILD_MACHINE } from '../../nodes/builders';
import { mayUseSpot, replicaRequest } from '../../nodes/placement';
import { isOnline, ONLINE_WINDOW_MS } from '../../nodes/registry';
import { machineBusy } from '../../nodes/machine-action';
import { notOnline } from '../../nodes/reconciler/schedule';
import { volumeFor } from '../../nodes/volumes';
import { HOURS_PER_MONTH } from '../../prices/costs';
import type { PlatformSettings } from '../../settings';
import { call, connect, destroyPending, provisionMachine, requireAccount } from '../adapters';
import type { Ctx } from '../context';
import { drainNode, removeNode } from '../nodes';
import {
	busy,
	fail,
	holdsData,
	members,
	monthlyNow,
	note,
	pending,
	poolCtx,
	sizesOf,
	type PoolRow
} from './helpers';

/** Queued this long, a deployment has been through the scheduler and found no room. */
export const WAITING_MS = 15_000;
/** A pool machine that just joined gets this long to take the waiting work before another is added. */
const SETTLING_MS = 2 * 60_000;
/** After a provider error, wait this long before asking it again. */
export const ERROR_BACKOFF_MS = 5 * 60_000;

/** A spot machine offline this long is looked up at its provider, to see if it was taken back. */
export const RECLAIM_CHECK_MS = ONLINE_WINDOW_MS + 60_000;

/** Whether one machine of `size` could take the whole deployment, or for build machines, its build. */
function fits(dep: typeof deployment.$inferSelect, size: PoolSizeRow, builds: PoolRow['builds']) {
	// any size has room for a build: its memory is sized to the machine
	if (builds === 'only') return !size.gpu;
	// GPU machines are dear: they're only added for work that needs their GPUs
	const gpus = gpuRequest(dep.config);
	if (size.gpu ? !gpus || !offerFits(size.gpu, gpus) : gpus) return false;
	const one = replicaRequest(dep.config);
	// replicas of a registry image spread over machines; anything else needs them all on one
	const together =
		dep.config.source?.type === 'image' || dep.config.deploy.cronSchedule
			? 1
			: dep.config.deploy.replicas;
	return (
		one.memoryMb * together <= usableMemoryMb(size.memoryMb) &&
		one.cpus * together <= size.vcpus &&
		(!gpus || gpus.count * together <= size.gpu!.count)
	);
}

/**
 * Deployments a new machine in this pool would take: queued long enough to
 * have found no room, not tied to another node by data or a pin, in the
 * pool's environment, and small enough for one of its sizes. The longest
 * waiting come first. A pool of build machines takes builds waiting for one
 * instead, wherever they'll run; other pools leave those to it.
 */
export function waitingFor(db: Db, row: PoolRow, now: number) {
	const sizes = sizesOf(row);
	if (row.forEnvironment && !row.environmentId) return [];
	return db
		.select()
		.from(deployment)
		.where(eq(deployment.status, 'queued'))
		.all()
		.filter((dep) => {
			if (now - dep.createdAt.getTime() < WAITING_MS) return false;
			if (row.forEnvironment && dep.environmentId !== row.environmentId) return false;
			const forMachine = !!dep.message?.startsWith(WAITING_FOR_BUILD_MACHINE);
			if (row.builds === 'only') return forMachine && sizes.some((s) => fits(dep, s, row.builds));
			if (forMachine) return false;
			if (dep.config.deploy.node) return false;
			// waiting for the services it starts after, not for room: a machine wouldn't help
			if (notOnline(db, dep).length) return false;
			// spot machines only take work that allows them
			if (row.spot && !mayUseSpot(dep.config)) return false;
			if (dep.config.volume?.mountPath && volumeFor(db, dep.serviceId, dep.environmentId)?.nodeId) {
				return false;
			}
			return sizes.some((size) => fits(dep, size, row.builds));
		})
		.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/** One machine of `size` more, if the pool's maximum and spend cap allow it. */
function roomFor(db: Db, row: PoolRow, machines: number, size: PoolSizeRow) {
	if (machines >= row.maxNodes) return false;
	if (row.monthlyCap === null || size.hourly === null) return true;
	const now = monthlyNow(db, row);
	return now === null || now + size.hourly * HOURS_PER_MONTH <= row.monthlyCap + 0.005;
}

/**
 * The size to grow with for waiting work: the cheapest that fits the
 * deployment that has waited longest, within the cap. When that can't be
 * afforded, the next deployment in line gets a go.
 */
export function sizeFor(
	db: Db,
	row: PoolRow,
	work: (typeof deployment.$inferSelect)[],
	machines: number
) {
	for (const dep of work) {
		const size = sizesOf(row).find((s) => fits(dep, s, row.builds));
		if (size && roomFor(db, row, machines, size)) return size;
	}
	return null;
}

async function grow(ctx: Ctx, row: PoolRow, size: PoolSizeRow, reason: string, now: number) {
	const account = requireAccount(ctx, row.adapterAccountId);
	const name = `${row.name}-${randomBytes(2).toString('hex')}`;
	try {
		const origin = row.origin;
		await provisionMachine(
			ctx,
			account,
			{
				name,
				region: row.region,
				offer: size.offer,
				cordoned: false,
				poolId: row.id,
				gpu: size.gpu,
				spot: row.spot
			},
			origin
		);
		const what = sizesOf(row).length > 1 ? `${name} (${size.offerName})` : name;
		note(ctx.db, row.id, `Adding ${what} ${reason}`, now);
		console.log(`[pools] ${row.name}: adding ${what} ${reason}`);
	} catch (error) {
		fail(ctx.db, row.id, error, now);
		console.error(`[pools] ${row.name}: couldn't add a machine:`, error);
	}
}

/** Destroys a pool machine that runs nothing; false when it can't go yet. */
async function shrink(ctx: Ctx, row: PoolRow, target: typeof node.$inferSelect, now: number) {
	try {
		// nothing new lands on it while its machine is destroyed
		ctx.db.update(node).set({ cordoned: true }).where(eq(node.id, target.id)).run();
		await removeNode(ctx, { ...target, cordoned: true });
		note(ctx.db, row.id, `Removed ${target.name}, which was idle`, now);
		console.log(`[pools] ${row.name}: removed ${target.name}`);
		return true;
	} catch (error) {
		ctx.db.update(node).set({ cordoned: target.cordoned }).where(eq(node.id, target.id)).run();
		fail(ctx.db, row.id, error, now);
		return false;
	}
}

/** A removing pool destroys each machine once it has drained, then goes itself. */
export async function shrinkRemoving(ctx: Ctx, row: PoolRow, now = Date.now()) {
	for (const token of pending(ctx.db, row.id)) {
		await destroyPending(ctx, token).catch((error) => fail(ctx.db, row.id, error, now));
	}
	for (const n of members(ctx.db, row.id)) {
		if (busy(ctx.db, n.id) || holdsData(ctx.db, n.id)) continue;
		await removeNode(ctx, n).catch((error) => fail(ctx.db, row.id, error, now));
	}
	if (!members(ctx.db, row.id).length && !pending(ctx.db, row.id).length) {
		ctx.db.transaction((tx) => {
			// the columns predate ON DELETE SET NULL
			tx.update(joinToken).set({ poolId: null }).where(eq(joinToken.poolId, row.id)).run();
			tx.delete(nodePool).where(eq(nodePool.id, row.id)).run();
		});
		console.log(`[pools] removed ${row.name}`);
	}
	notifyNodes();
}

/**
 * One autoscaler pass over every pool:
 *
 * - machines that never enrolled (their join token expired) are destroyed;
 * - below its minimum, or with work waiting that would fit, a pool adds one
 *   machine at a time, within its maximum and spend cap;
 * - a machine that has run nothing for `idleMinutes` is removed, down to the
 *   minimum. Machines holding data, serving as edge nodes or running the
 *   tunnel's connector stay.
 */
export async function autoscale(
	db: Db,
	secrets: Secrets,
	settings: PlatformSettings,
	now = Date.now()
) {
	await reclaimSpot(db, secrets, settings, now);
	const connector = db.select({ nodeId: publicTunnel.nodeId }).from(publicTunnel).get()?.nodeId;
	for (const row of db.select().from(nodePool).all()) {
		const ctx = poolCtx(db, secrets, settings, row);
		if (row.removing) {
			await shrinkRemoving(ctx, row, now);
			continue;
		}
		const backingOff = row.errorAt && now - row.errorAt.getTime() < ERROR_BACKOFF_MS;

		// machines that never enrolled: destroyed, and counted as an error, which backs off
		const expired = pending(db, row.id).filter((t) => t.expiresAt.getTime() <= now);
		for (const token of expired) {
			await destroyPending(ctx, token)
				.then(() =>
					fail(db, row.id, `${token.name} didn't enroll within an hour, so it was destroyed`, now)
				)
				.catch((error) => fail(db, row.id, error, now));
		}
		if (expired.length) continue;

		const nodes = members(db, row.id);
		const waiting = pending(db, row.id);
		const minNodes = row.forEnvironment && !row.environmentId ? 0 : row.minNodes;

		// idle bookkeeping, for every machine
		for (const n of nodes) {
			const idle = !busy(db, n.id);
			if (idle && !n.idleSince) {
				db.update(node)
					.set({ idleSince: new Date(now) })
					.where(eq(node.id, n.id))
					.run();
				n.idleSince = new Date(now);
			} else if (!idle && n.idleSince) {
				db.update(node).set({ idleSince: null }).where(eq(node.id, n.id)).run();
				n.idleSince = null;
			}
		}

		// grow: one machine at a time, once the last one has settled
		// a machine that just joined may still be about to take the waiting work
		const settling = nodes.some(
			(n) => now - n.createdAt.getTime() < SETTLING_MS && (!isOnline(n, now) || !!n.idleSince)
		);
		const machines = nodes.length + waiting.length;
		if (!backingOff && !waiting.length && !settling) {
			// the minimum is kept with the cheapest size
			const cheapest = sizesOf(row)[0]!;
			if (machines < minNodes && roomFor(db, row, machines, cheapest)) {
				await grow(
					ctx,
					row,
					cheapest,
					`to keep ${minNodes} machine${minNodes === 1 ? '' : 's'}`,
					now
				);
				continue;
			}
			const work = waitingFor(db, row, now);
			const size = work.length ? sizeFor(db, row, work, machines) : null;
			if (size) {
				await grow(
					ctx,
					row,
					size,
					`for ${work.length} waiting deployment${work.length === 1 ? '' : 's'}`,
					now
				);
				continue;
			}
		}

		// shrink: the longest idle first, one per pass
		if (nodes.length > minNodes && !waitingFor(db, row, now).length) {
			const idle = nodes
				.filter(
					(n) =>
						n.idleSince &&
						now - n.idleSince.getTime() >= row.idleMinutes * 60_000 &&
						!n.edge &&
						n.id !== connector &&
						!holdsData(db, n.id)
				)
				.sort((a, b) => a.idleSince!.getTime() - b.idleSince!.getTime());
			if (idle[0]) await shrink(ctx, row, idle[0], now);
		}
	}
}

/**
 * Spot machines the provider took back. A spot machine that's been offline
 * for a while is looked up at its provider; once it's gone, the node is
 * marked reclaimed, its work moves elsewhere (as when draining), and its pool
 * no longer counts it, so it can grow a replacement. The node is removed
 * once nothing is left on it. A machine that's only unreachable stays.
 */
export async function reclaimSpot(
	db: Db,
	secrets: Secrets,
	settings: PlatformSettings,
	now = Date.now()
) {
	const spot = db
		.select()
		.from(node)
		.where(eq(node.spot, true))
		.all()
		.filter((n) => n.adapterAccountId && n.providerNodeId);
	for (const n of spot) {
		const ctx: Ctx = {
			db,
			secrets,
			settings,
			userId: 'system',
			organizationId: ''
		};
		if (n.reclaimedAt) {
			if (!busy(db, n.id)) {
				await removeNode(ctx, n).then(
					() => console.log(`[pools] removed ${n.name}, a spot machine its provider took back`),
					(error) => console.error(`[pools] couldn't remove ${n.name}:`, error)
				);
			}
			continue;
		}
		if (isOnline(n, now) || !n.lastSeenAt || now - n.lastSeenAt.getTime() < RECLAIM_CHECK_MS) {
			continue;
		}
		// stopped for a restart Tramline asked for, not taken back
		if (machineBusy(n.machineAction, now)) continue;
		const account = db
			.select()
			.from(adapterAccount)
			.where(eq(adapterAccount.id, n.adapterAccountId!))
			.get();
		if (!account) continue;
		let machine;
		try {
			const { adapter, creds } = connect(ctx, account);
			machine = await call(account, () => adapter.getNode(creds, n.providerNodeId!));
		} catch (error) {
			console.error(`[pools] couldn't look up ${n.name}:`, error);
			continue;
		}
		if (machine && machine.status !== 'stopped') continue;
		const reclaimedAt = new Date(now);
		db.update(node).set({ reclaimedAt }).where(eq(node.id, n.id)).run();
		const moved = drainNode(ctx, { ...n, reclaimedAt }, null);
		if (n.poolId) {
			note(db, n.poolId, `${account.name} took back ${n.name}, a spot machine`, now);
		}
		console.log(
			`[pools] ${n.name}: its spot machine was taken back; moving ${moved.moved} deployment${moved.moved === 1 ? '' : 's'}`
		);
	}
}
