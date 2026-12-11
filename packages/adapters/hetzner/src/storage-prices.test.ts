import { describe, expect, it } from 'vitest';
import { hetznerStoragePrices } from './storage-prices';

describe('Hetzner Object Storage prices', () => {
	it("are the project's flat charge and overage, in dollars at the day's rate", async () => {
		const prices = await hetznerStoragePrices(async (currency) =>
			currency === 'EUR' ? 1.1 : null
		);
		expect(prices).toMatchObject({
			unit: 'GB',
			base: { monthly: 7.139, per: 'account', includedUnits: 1000, includedEgressUnits: 1000 },
			egressPerUnit: 0.0011
		});
		// €0.0087 a TB-hour, for 730 hours, per GB
		expect(prices!.storedPerUnitMonth).toBeCloseTo(0.0087 * 0.73 * 1.1, 6);
	});

	it("aren't known without an exchange rate", async () => {
		expect(await hetznerStoragePrices(async () => null)).toBeNull();
	});
});
