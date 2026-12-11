import { describe, expect, it } from 'vitest';
import { lightsailPrices } from './storage-prices';

describe('Lightsail bucket prices', () => {
	it("are the smallest plan per bucket, then the region's overage", () => {
		expect(lightsailPrices('ap-south-1')).toMatchObject({
			unit: 'GiB',
			storedPerUnitMonth: 0.025,
			egressPerUnit: 0.1093,
			base: { monthly: 1, per: 'bucket', includedUnits: 5, includedEgressUnits: 25 }
		});
		expect(lightsailPrices('ap-south-1').estimate).toBeUndefined();
		expect(lightsailPrices('xx-nowhere-1')).toMatchObject({ egressPerUnit: 0.09, estimate: true });
	});
});
