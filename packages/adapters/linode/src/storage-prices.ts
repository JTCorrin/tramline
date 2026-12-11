import type { StoragePrices } from '@tramline/adapter-sdk';

/**
 * Object Storage is a subscription on the account: $5 a month from the first
 * bucket, which includes 250 GB stored, then $0.02 per GB stored; traffic
 * out comes from the account's transfer pool (1 TB with Object Storage),
 * then $0.005 per GB. From https://www.akamai.com/cloud/pricing/object-storage
 * (checked 2026-12-10). Akamai says overage may vary by data center; this is
 * the listed rate.
 */
export const OBJECT_STORAGE_PRICES: StoragePrices = {
	unit: 'GB',
	storedPerUnitMonth: 0.02,
	egressPerUnit: 0.005,
	base: { monthly: 5, per: 'account', includedUnits: 250, includedEgressUnits: 1000 },
	source: 'https://www.akamai.com/cloud/pricing/object-storage'
};
