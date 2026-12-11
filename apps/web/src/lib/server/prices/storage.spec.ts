import type { StoragePrices } from '@tramline/adapter-sdk';
import { describe, expect, it } from 'vitest';
import { adapterAccount, bucket } from '../db/schema';
import { seedCtx } from '../testing';
import { bucketCosts } from './storage';

const SOURCE = 'https://storage.fake.invalid/pricing';

function withBuckets(
	buckets: {
		id: string;
		account?: string | null;
		bytes: number | null;
		prices: StoragePrices | null;
	}[]
) {
	const ctx = seedCtx();
	for (const id of ['acct-a', 'acct-b']) {
		ctx.db
			.insert(adapterAccount)
			.values({ id, adapter: 'fake', name: id, credentials: '{}' })
			.run();
	}
	const at = new Date('2026-12-10T00:00:00Z');
	for (const b of buckets) {
		ctx.db
			.insert(bucket)
			.values({
				id: b.id,
				serviceId: `svc-${b.id}`,
				environmentId: 'env',
				name: `tl-${b.id}`,
				accountId: b.account === undefined ? 'acct-a' : b.account,
				region: 'fake-1',
				status: 'ready',
				bytes: b.bytes,
				prices: b.prices,
				pricesAt: b.prices ? at : null
			})
			.run();
	}
	return bucketCosts(ctx.db);
}

describe('what a provider bucket costs', () => {
	it('is what it stores, when there is no flat charge', () => {
		const costs = withBuckets([
			{
				id: 'a',
				bytes: 2 * 2 ** 30,
				prices: { unit: 'GiB', storedPerUnitMonth: 0.023, egressPerUnit: 0.09, source: SOURCE }
			}
		]);
		expect(costs.get('a')).toMatchObject({ monthly: 0.05, base: null, estimate: false });
	});

	it("is a bucket's plan, and storage past what it includes", () => {
		const plan: StoragePrices = {
			unit: 'GiB',
			storedPerUnitMonth: 0.025,
			egressPerUnit: 0.09,
			base: { monthly: 1, per: 'bucket', includedUnits: 5, includedEgressUnits: 25 },
			source: SOURCE
		};
		const costs = withBuckets([
			{ id: 'small', bytes: 2 ** 30, prices: plan },
			{ id: 'big', bytes: 45 * 2 ** 30, prices: plan }
		]);
		expect(costs.get('small')!.monthly).toBe(1);
		expect(costs.get('big')).toMatchObject({ monthly: 2, base: { sharedBy: 1, per: 'bucket' } });
	});

	it("shares an account's flat charge evenly, and storage past it by what each holds", () => {
		const sub: StoragePrices = {
			unit: 'GB',
			storedPerUnitMonth: 0.02,
			egressPerUnit: 0.005,
			base: { monthly: 5, per: 'account', includedUnits: 250, includedEgressUnits: 1000 },
			source: SOURCE
		};
		const costs = withBuckets([
			{ id: 'a', bytes: 300e9, prices: sub },
			{ id: 'b', bytes: 0, prices: sub },
			// not counted yet: holds nothing as far as anyone knows
			{ id: 'c', bytes: null, prices: sub },
			// another account's subscription
			{ id: 'd', account: 'acct-b', bytes: 10e9, prices: sub }
		]);
		// 50 GB over: $1, all a's; $5 three ways
		expect(costs.get('a')).toMatchObject({ monthly: 2.67, base: { sharedBy: 3 } });
		expect(costs.get('b')!.monthly).toBe(1.67);
		expect(costs.get('c')!.monthly).toBe(1.67);
		expect(costs.get('d')).toMatchObject({ monthly: 5, base: { sharedBy: 1 } });
	});

	it("leaves out buckets whose prices aren't known, and self-hosted ones", () => {
		const costs = withBuckets([
			{ id: 'unknown', bytes: 1, prices: null },
			{
				id: 'garage',
				account: null,
				bytes: 1,
				prices: { unit: 'GB', storedPerUnitMonth: 1, egressPerUnit: 1, source: SOURCE }
			}
		]);
		expect(costs.size).toBe(0);
	});

	it('says when a price is an estimate', () => {
		const costs = withBuckets([
			{
				id: 'a',
				bytes: 0,
				prices: {
					unit: 'GiB',
					storedPerUnitMonth: 0.023,
					egressPerUnit: 0.09,
					estimate: true,
					source: SOURCE
				}
			}
		]);
		expect(costs.get('a')).toMatchObject({ monthly: 0, estimate: true, source: SOURCE });
	});
});
