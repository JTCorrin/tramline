import type { StoragePrices } from '@tramline/adapter-sdk';
import type { BucketCost } from '@tramline/contracts';
import { isNotNull } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { bucket } from '../db/schema';

const BYTES: Record<StoragePrices['unit'], number> = { GB: 1e9, GiB: 2 ** 30 };

const cents = (n: number) => Math.round(n * 100) / 100;

type Row = Pick<
	typeof bucket.$inferSelect,
	'id' | 'accountId' | 'region' | 'bytes' | 'prices' | 'pricesAt'
>;

/**
 * What each provider bucket costs a month, by bucket ID, from what it holds
 * now and its provider's prices (kept on the bucket by the bucket jobs):
 *
 * - a flat charge per bucket (a plan), plus storage past what it includes;
 * - a flat charge per account, which its buckets share: split evenly, plus
 *   storage past what it includes across them all, split by what each holds;
 * - otherwise, what it stores.
 *
 * Traffic out isn't counted: Tramline can't see it, so only its price is
 * given. Nor are buckets on the account that Tramline didn't make. Self-hosted
 * buckets aren't here: they cost their part of the node they run on.
 */
export function bucketCosts(db: DbOrTx): Map<string, BucketCost> {
	const rows: Row[] = db
		.select({
			id: bucket.id,
			accountId: bucket.accountId,
			region: bucket.region,
			bytes: bucket.bytes,
			prices: bucket.prices,
			pricesAt: bucket.pricesAt
		})
		.from(bucket)
		.where(isNotNull(bucket.accountId))
		.all();
	const units = (row: Row) => (row.bytes ?? 0) / BYTES[row.prices!.unit];

	// buckets sharing an account's flat charge
	const sharing = new Map<string, Row[]>();
	for (const row of rows) {
		if (row.prices?.base?.per !== 'account') continue;
		const group = sharing.get(row.accountId!) ?? [];
		group.push(row);
		sharing.set(row.accountId!, group);
	}

	const costs = new Map<string, BucketCost>();
	for (const row of rows) {
		const prices = row.prices;
		if (!prices || !row.pricesAt) continue;
		const { base } = prices;
		const held = units(row);
		let monthly: number;
		let sharedBy = 1;
		if (!base) {
			monthly = held * prices.storedPerUnitMonth;
		} else if (base.per === 'bucket') {
			monthly = base.monthly + Math.max(0, held - base.includedUnits) * prices.storedPerUnitMonth;
		} else {
			const group = sharing.get(row.accountId!)!;
			sharedBy = group.length;
			const total = group.reduce((sum, r) => sum + units(r), 0);
			const over = Math.max(0, total - base.includedUnits) * prices.storedPerUnitMonth;
			monthly = base.monthly / sharedBy + (total > 0 ? (over * held) / total : 0);
		}
		costs.set(row.id, {
			monthly: cents(monthly),
			unit: prices.unit,
			storedPerUnitMonth: prices.storedPerUnitMonth,
			egressPerUnit: prices.egressPerUnit,
			base: base ? { ...base, sharedBy } : null,
			estimate: prices.estimate ?? false,
			source: prices.source,
			pricesAt: row.pricesAt.toISOString()
		});
	}
	return costs;
}
