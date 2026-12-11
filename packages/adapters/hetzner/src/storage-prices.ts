import type { StoragePrices } from '@tramline/adapter-sdk';

/**
 * Object Storage is billed on the project from the first bucket: €6.49 a
 * month (excl. VAT), which includes 1 TB stored and 1 TB out across every
 * bucket, then €0.0087 per TB-hour stored and €1.00 per TB out, the same in
 * every location. From https://www.hetzner.com/storage/object-storage/
 * (checked 2026-12-10). Converted to US dollars at the ECB's daily rate, as
 * Hetzner's machine prices are; null when there's no rate.
 */
export const EUROS = {
	base: 6.49,
	includedGb: 1000,
	includedEgressGb: 1000,
	/** €0.0087 per TB-hour, for a 730-hour month, per GB. */
	storedPerGbMonth: (0.0087 * 730) / 1000,
	egressPerGb: 1 / 1000
};
export const HETZNER_PRICES_SOURCE = 'https://www.hetzner.com/storage/object-storage/';

const usd = (euros: number, rate: number) => Math.round(euros * rate * 1e6) / 1e6;

export async function hetznerStoragePrices(
	toUsd: (currency: string) => Promise<number | null>
): Promise<StoragePrices | null> {
	const rate = await toUsd('EUR');
	if (rate === null) return null;
	return {
		unit: 'GB',
		storedPerUnitMonth: usd(EUROS.storedPerGbMonth, rate),
		egressPerUnit: usd(EUROS.egressPerGb, rate),
		base: {
			monthly: usd(EUROS.base, rate),
			per: 'account',
			includedUnits: EUROS.includedGb,
			includedEgressUnits: EUROS.includedEgressGb
		},
		source: HETZNER_PRICES_SOURCE
	};
}
