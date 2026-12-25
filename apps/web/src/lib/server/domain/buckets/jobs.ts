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
/** How often a provider bucket's prices are asked for again (from its adapter's table). */
export const PRICES_EVERY_MS = 24 * 3600_000;
/** When the adapter didn't know them (e.g. no exchange rate), they're asked for again after this. */
export const PRICES_RETRY_MS = 10 * 60_000;
/** A failed provider call is tried again after this, doubling up to RETRY_MAX_MS. */
export const RETRY_FIRST_MS = 30_000;
export const RETRY_MAX_MS = 30 * 60_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const backoff = (attempts: number) => Math.min(RETRY_FIRST_MS * 2 ** attempts, RETRY_MAX_MS);

type BucketRow = typeof bucket.$inferSelect;
type KeyRow = typeof bucketKey.$inferSelect;

/** Reaches the storage of buckets on compute accounts. */
function providers(db: Db, secrets: Secrets) {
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
	return { storageFor, target };
}

/**
 * The provider's side of buckets that deployments wait on, which can take a
 * while and so runs apart from deploys: making buckets, issuing keys for the
 * deployments that use them and revoking keys nothing uses. Self-hosted
 * buckets are the agent's (see `recordBucketReports`).
 */
export async function runBucketJobs(db: Db, secrets: Secrets, now = Date.now()) {
	const swept = sweepBuckets(db);
	// self-hosted keys are made here, and loaded into Garage by its agent
	let changed = makeGarageKeys(db, secrets) || swept;
	const { storageFor, target } = providers(db, secrets);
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

		// Where a provider's keys can't be limited to one service (`bucket`: a few per
		// bucket; `account`: one for everything), the bucket's services share one key:
		// each keeps its own row, so references and revocation work as for per-service
		// keys, but the provider makes one key and it's revoked once no row uses it.
		const shared = storage.keyScope !== 'service';
		let keys = db.select().from(bucketKey).where(eq(bucketKey.bucketId, row.id)).all();
		const sharing = (key: KeyRow) =>
			keys.filter((k) => k.id !== key.id && k.providerKeyId === key.providerKeyId);
		for (const key of [...keys]) {
			if (!keys.includes(key)) continue;
			if (key.retryAt && key.retryAt.getTime() > now) continue;
			try {
				if (key.status === 'revoking') {
					const others = shared && key.providerKeyId ? sharing(key) : [];
					// another service still uses the shared key: only this service's row goes
					if (others.some((k) => k.status !== 'revoking')) {
						db.delete(bucketKey).where(eq(bucketKey.id, key.id)).run();
						keys = keys.filter((k) => k !== key);
						continue;
					}
					if (key.providerKeyId) await storage.revokeKey(creds, target(row), key.providerKeyId);
					for (const gone of [key, ...others]) {
						db.delete(bucketKey).where(eq(bucketKey.id, gone.id)).run();
					}
					keys = keys.filter((k) => k !== key && !others.includes(k));
				} else if (
					(key.status === 'pending' || key.status === 'failed') &&
					row.status === 'ready' &&
					!key.providerKeyId
				) {
					const existing = shared
						? keys.find((k) => k.status === 'active' && k.providerKeyId && k.secretKey)
						: undefined;
					const made = existing
						? null
						: await storage.issueKey(
								creds,
								target(row),
								// a shared key is the bucket's, not one service's
								shared ? `tramline-${row.name}` : `tramline-${key.serviceId}`
							);
					const values = existing
						? {
								accessKeyId: existing.accessKeyId,
								secretKey: existing.secretKey,
								providerKeyId: existing.providerKeyId
							}
						: {
								accessKeyId: made!.accessKeyId,
								secretKey: secrets.encrypt(made!.secretAccessKey),
								providerKeyId: made!.id
							};
					db.update(bucketKey)
						.set({ status: 'active', error: null, attempts: 0, retryAt: null, ...values })
						.where(eq(bucketKey.id, key.id))
						.run();
					Object.assign(key, { status: 'active', ...values });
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

		// The account's one key is the one its owner pasted in, and they may have replaced it
		// since services were given a copy: they get the new one. Issuing an account-wide
		// key makes no provider call, so it's checked every time.
		const copies = keys.filter((k) => k.status === 'active' && k.secretKey);
		if (storage.keyScope === 'account' && row.status === 'ready' && copies.length) {
			try {
				const current = await storage.issueKey(creds, target(row), `tramline-${row.name}`);
				for (const key of copies) {
					if (
						key.accessKeyId === current.accessKeyId &&
						secrets.decrypt(key.secretKey!) === current.secretAccessKey
					) {
						continue;
					}
					db.update(bucketKey)
						.set({
							accessKeyId: current.accessKeyId,
							secretKey: secrets.encrypt(current.secretAccessKey),
							providerKeyId: current.id
						})
						.where(eq(bucketKey.id, key.id))
						.run();
					changed = true;
				}
			} catch {
				// checked again next time
			}
		}
	}
	// deployments waiting on keys can go on
	if (changed) notifyNodes();
	return changed;
}

/**
 * The rest, which nothing waits on, and which runs apart because emptying a
 * big bucket can take many minutes: deleting buckets whose service or
 * environment is gone, counting what they hold, and keeping the provider's
 * prices for them (see `bucketCosts`).
 */
export async function runBucketUpkeep(db: Db, secrets: Secrets, now = Date.now()) {
	const { storageFor, target } = providers(db, secrets);
	for (const { id } of db
		.select({ id: bucket.id })
		.from(bucket)
		.where(isNotNull(bucket.accountId))
		.all()) {
		// as it is now: an earlier one may have taken a while
		const row = db.select().from(bucket).where(eq(bucket.id, id)).get();
		const provider = row && storageFor(row);
		if (!provider) continue;
		const { storage, creds } = provider;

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

		// only once it's made: writing to a failed bucket would put off its retry
		if (
			row.status === 'ready' &&
			storage.prices &&
			now - (row.pricesAt?.getTime() ?? 0) >= PRICES_EVERY_MS
		) {
			const prices = await storage.prices(row.region).catch(() => null);
			db.update(bucket)
				.set(
					prices
						? { prices, pricesAt: new Date(now) }
						: // kept as they were, and asked for again soon
							{ pricesAt: new Date(now - PRICES_EVERY_MS + PRICES_RETRY_MS) }
				)
				.where(eq(bucket.id, row.id))
				.run();
		}
	}
}
