import { describe, expect, it } from 'vitest';
import { EGRESS_PER_GB } from './pricing';
import { s3Prices, S3_PRICES_SOURCE } from './storage-prices';

describe('S3 prices', () => {
	it("are the region's Standard rate, by the GiB", () => {
		expect(s3Prices('eu-central-1')).toEqual({
			unit: 'GiB',
			storedPerUnitMonth: 0.0245,
			egressPerUnit: EGRESS_PER_GB,
			source: S3_PRICES_SOURCE
		});
	});

	it("are us-east-1's, as an estimate, for a region not in the table", () => {
		expect(s3Prices('xx-nowhere-1')).toMatchObject({ storedPerUnitMonth: 0.023, estimate: true });
	});
});
