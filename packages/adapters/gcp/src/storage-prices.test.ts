import { describe, expect, it } from 'vitest';
import { PREMIUM_EGRESS_PER_GB } from './prices';
import { gcsPrices } from './storage-prices';

describe('Cloud Storage prices', () => {
	it("are the region's Standard rate where the table has it, and an estimate elsewhere", () => {
		expect(gcsPrices('us-central1')).toMatchObject({
			unit: 'GiB',
			storedPerUnitMonth: 0.02,
			egressPerUnit: PREMIUM_EGRESS_PER_GB
		});
		expect(gcsPrices('us-central1').estimate).toBeUndefined();
		expect(gcsPrices('asia-northeast1')).toMatchObject({
			storedPerUnitMonth: 0.023,
			estimate: true
		});
	});
});
