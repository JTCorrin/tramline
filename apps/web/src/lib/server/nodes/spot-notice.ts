import type { SpotNotice, SpotNoticeProtocol } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { getAdapter } from '../adapters/registry';
import type { DbOrTx } from '../db/client';
import { adapterAccount, node, nodePool } from '../db/schema';
import type { Ctx } from '../domain/context';
import { drainNode } from '../domain/nodes';

type NodeRow = typeof node.$inferSelect;

/**
 * Spot machines hear from their provider before it takes them back: two
 * minutes' notice on AWS, about 30 seconds on GCP and Azure. The node's agent
 * watches its metadata service for it (see the agent's spotwatch.ts), and
 * when the notice comes the machine is treated as taken back at once: its
 * work moves while it still runs, and its pool grows a replacement, rather
 * than both waiting until it has been offline for 90 seconds.
 */

/**
 * The metadata protocol this node's agent should watch: on a spot machine
 * whose adapter says how its machines hear, and whose agent can watch.
 */
export function spotNoticeFor(db: DbOrTx, self: NodeRow | undefined): SpotNoticeProtocol | null {
	if (!self?.spot || !self.adapterAccountId) return null;
	if (!self.info?.features?.includes('spot-notice')) return null;
	const account = db
		.select({ adapter: adapterAccount.adapter })
		.from(adapterAccount)
		.where(eq(adapterAccount.id, self.adapterAccountId))
		.get();
	return (account && getAdapter(account.adapter)?.capabilities.spotNotice) || null;
}

/**
 * A spot machine's provider said it's taking the machine back. The node is
 * marked taken back (it costs nothing from now on, and its pool stops
 * counting it), and its work moves to other nodes, as when draining. False
 * when there was nothing to do: not a spot machine, or already taken back.
 */
export function noticeSpot(ctx: Ctx, nodeId: string, notice: SpotNotice) {
	const target = ctx.db.select().from(node).where(eq(node.id, nodeId)).get();
	if (!target?.spot || target.reclaimedAt) return false;
	const reclaimedAt = new Date();
	ctx.db.update(node).set({ reclaimedAt }).where(eq(node.id, nodeId)).run();
	const moved = drainNode(ctx, { ...target, reclaimedAt }, null);
	const when = notice.at ? ` at ${notice.at.slice(11, 19)} UTC` : '';
	const what = `${target.name}'s provider gave notice it's taking the spot machine back${when}; moving ${moved.moved} deployment${moved.moved === 1 ? '' : 's'}`;
	if (target.poolId) {
		ctx.db
			.update(nodePool)
			.set({ activity: what, activityAt: reclaimedAt, error: null, errorAt: null })
			.where(eq(nodePool.id, target.poolId))
			.run();
	}
	console.log(`[spot] ${what}`);
	return true;
}
