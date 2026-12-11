import type { StoragePrices } from '@tramline/adapter-sdk';

/**
 * Spaces is a subscription on the account: $5 a month from the first
 * bucket, which includes 250 GiB stored across every bucket and 1 TiB out,
 * then $0.02 per GiB stored and $0.01 per GiB out, the same in every
 * region. From https://docs.digitalocean.com/products/spaces/details/pricing/
 * (checked 2026-12-10).
 */
export const SPACES_PRICES: StoragePrices = {
	unit: 'GiB',
	storedPerUnitMonth: 0.02,
	egressPerUnit: 0.01,
	base: { monthly: 5, per: 'account', includedUnits: 250, includedEgressUnits: 1024 },
	source: 'https://docs.digitalocean.com/products/spaces/details/pricing/'
};
