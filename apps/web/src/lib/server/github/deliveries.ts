import { lt, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { DbOrTx } from '../db/client';
import { githubDelivery } from '../db/schema';

/**
 * GitHub redelivers a webhook for up to three days. One that says it
 * happened longer ago than this is somebody sending an old one again.
 */
export const DELIVERY_MAX_AGE_MS = 4 * 24 * 3600_000;
/** Longer than a delivery is accepted for, so none is forgotten while it could still be sent. */
const REMEMBER_MS = DELIVERY_MAX_AGE_MS + 24 * 3600_000;

/**
 * Notes a delivery, or says it was handled before. It's known by its body,
 * which is what GitHub signs: the delivery ID is only a header, which
 * whoever sends an old one again can change.
 */
export function claimDelivery(db: DbOrTx, body: string, now = Date.now()) {
	db.delete(githubDelivery)
		.where(lt(githubDelivery.receivedAt, new Date(now - REMEMBER_MS)))
		.run();
	const id = createHash('sha256').update(body).digest('hex');
	const { changes } = db
		.insert(githubDelivery)
		.values({ id, receivedAt: new Date(now) })
		.onConflictDoNothing()
		.run();
	return changes ? id : null;
}

/** Forgets a delivery that couldn't be handled, so GitHub can send it again. */
export function releaseDelivery(db: DbOrTx, id: string) {
	db.delete(githubDelivery).where(eq(githubDelivery.id, id)).run();
}

/** Whether an event happened too long ago to be GitHub sending it: seconds, or an ISO time. */
export function isStale(at: number | string | null | undefined, now = Date.now()) {
	if (at === null || at === undefined) return false;
	const ms = typeof at === 'number' ? at * 1000 : Date.parse(at);
	return now - ms > DELIVERY_MAX_AGE_MS;
}
