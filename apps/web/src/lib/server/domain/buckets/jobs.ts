import type { StorageBucket, StorageCapability } from '@tramline/adapter-sdk';
import { eq, isNotNull } from 'drizzle-orm';
import type { Secrets } from '../../crypto';
import type { Db } from '../../db/client';
import { adapterAccount, bucket, bucketKey } from '../../db/schema';
import { notifyNodes } from '../../nodes/bus';
import { connect } from '../adapters';
import { makeGarageKeys, sweepBuckets } from './lifecycle';

/** How often a provider bucket's size is counted. */
export const USAGE_EVERY_MS = 10 * 60_000;
/** A failed provider call is tried again after this, doubling up to RETRY_MAX_MS. */
export const RETRY_FIRST_MS = 30_000;
export const RETRY_MAX_MS = 30 * 60_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const backoff = (attempts: number) => Math.min(RETRY_FIRST_MS * 2 ** attempts, RETRY_MAX_MS);

type BucketRow = typeof bucket.$inferSelect;

/**
 * The provider's side of buckets, which can take a while and so runs apart
 * from deploys: making buckets, issuing keys for the deployments waiting
 * on them, revoking keys nothing uses, deleting buckets whose service or
 * environment is gone, and counting what they hold. Self-hosted buckets are
 * the agent's (see `recordBucketReports`).
 */
export async function runBucketJobs(db: Db, secrets: Secrets, now = Date.now()) {
	const swept = sweepBuckets(db);
	// self-hosted keys are made here, and loaded into Garage by its agent
	let changed = makeGarageKeys(db, secrets) || swept;
	const accounts = new Map(
		db
			.select()
			.from(adapterAccount)
			.all()
			.map((a) => [a.id, a])
	);
	/** The account's storage and credentials; null when it (or its adapter) is gone. */
	const storageFor = (row: BucketRow) => {
		const account = row.accountId ? accounts.get(row.accountId) : undefined;
		if (!account) return null;
		try {
			const { adapter, creds } = connect({ secrets }, account);
			return adapter.storage ? { storage: adapter.storage as StorageCapability, creds } : null;
		} catch {
			return null;
		}
	};
	const target = (row: BucketRow): StorageBucket => ({ name: row.name, region: row.region });

	const rows = db.select().from(bucket).where(isNotNull(bucket.accountId)).all();
	for (const row of rows) {
		const provider = storageFor(row);
		if (!provider) {
			if (row.status !== 'failed' && row.status !== 'deleting') {
				db.update(bucket)
					.set({
						status: 'failed',
						error: "Its compute account (or the account's adapter) is gone"
					})
					.where(eq(bucket.id, row.id))
					.run();
			}
			continue;
		}
		const { storage, creds } = provider;

		// making it, and trying again a while after a failure
		if (
			row.status === 'creating' ||
			(row.status === 'failed' && now - row.updatedAt.getTime() >= RETRY_FIRST_MS)
		) {
			try {
				await storage.createBucket(creds, target(row));
				db.update(bucket).set({ status: 'ready', error: null }).where(eq(bucket.id, row.id)).run();
				row.status = 'ready';
			} catch (error) {
				db.update(bucket)
					.set({ status: 'failed', error: message(error), updatedAt: new Date(now) })
					.where(eq(bucket.id, row.id))
					.run();
				continue;
			}
		}

		const keys = db.select().from(bucketKey).where(eq(bucketKey.bucketId, row.id)).all();
		for (const key of keys) {
			if (key.retryAt && key.retryAt.getTime() > now) continue;
			try {
				if (key.status === 'revoking') {
					if (key.providerKeyId) await storage.revokeKey(creds, target(row), key.providerKeyId);
					db.delete(bucketKey).where(eq(bucketKey.id, key.id)).run();
				} else if (
					(key.status === 'pending' || key.status === 'failed') &&
					row.status === 'ready' &&
					!key.providerKeyId
				) {
					const made = await storage.issueKey(creds, target(row), `tramline-${key.serviceId}`);
					db.update(bucketKey)
						.set({
							status: 'active',
							error: null,
							attempts: 0,
							retryAt: null,
							accessKeyId: made.accessKeyId,
							secretKey: secrets.encrypt(made.secretAccessKey),
							providerKeyId: made.id
						})
						.where(eq(bucketKey.id, key.id))
						.run();
					changed = true;
				}
			} catch (error) {
				db.update(bucketKey)
					.set({
						...(key.status === 'revoking' ? {} : { status: 'failed' as const }),
						error: message(error),
						attempts: key.attempts + 1,
						retryAt: new Date(now + backoff(key.attempts))
					})
					.where(eq(bucketKey.id, key.id))
					.run();
			}
		}

		if (row.status === 'deleting') {
			// once its keys are revoked
			const left = db
				.select({ id: bucketKey.id })
				.from(bucketKey)
				.where(eq(bucketKey.bucketId, row.id))
				.get();
			if (left) continue;
			try {
				await storage.emptyBucket(creds, target(row));
				await storage.deleteBucket(creds, target(row));
				db.delete(bucket).where(eq(bucket.id, row.id)).run();
			} catch (error) {
				db.update(bucket)
					.set({ error: message(error) })
					.where(eq(bucket.id, row.id))
					.run();
			}
			continue;
		}

		if (row.status === 'ready' && now - (row.usageAt?.getTime() ?? 0) >= USAGE_EVERY_MS) {
			try {
				const usage = await storage.usage(creds, target(row));
				db.update(bucket)
					.set({ objects: usage.objects, bytes: usage.bytes, usageAt: new Date(now) })
					.where(eq(bucket.id, row.id))
					.run();
			} catch {
				// counted next time
			}
		}
	}
	// deployments waiting on keys can go on
	if (changed) notifyNodes();
	return changed;
}
