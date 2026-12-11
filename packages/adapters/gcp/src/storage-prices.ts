import type { StoragePrices } from '@tramline/adapter-sdk';
import { PREMIUM_EGRESS_PER_GB } from './prices';

/**
 * Standard storage in a single region, US dollars per GiB-month. The
 * pricing page (https://cloud.google.com/storage/pricing, checked
 * 2026-12-10) lists $0.000027397 per GiB-hour, $0.02 a month, for Iowa
 * (us-central1); the cheapest tier, which South Carolina (us-east1),
 * Oregon (us-west1) and Belgium (europe-west1) share. The page shows other
 * regions only in a script-driven picker, so they're priced at $0.023 (the
 * common second tier) and marked as estimates. Traffic out is the Premium
 * Tier internet rate Compute Engine's prices use.
 */
export const GCS_STANDARD_PER_GIB: Record<string, number> = {
	'us-central1': 0.02,
	'us-east1': 0.02,
	'us-west1': 0.02,
	'europe-west1': 0.02
};
export const GCS_ESTIMATE_PER_GIB = 0.023;
export const GCS_PRICES_SOURCE = 'https://cloud.google.com/storage/pricing';

export function gcsPrices(region: string): StoragePrices {
	const listed = GCS_STANDARD_PER_GIB[region];
	return {
		unit: 'GiB',
		storedPerUnitMonth: listed ?? GCS_ESTIMATE_PER_GIB,
		egressPerUnit: PREMIUM_EGRESS_PER_GB,
		...(listed === undefined && { estimate: true }),
		source: GCS_PRICES_SOURCE
	};
}
