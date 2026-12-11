import type { StoragePrices } from '@tramline/adapter-sdk';

/**
 * Lightsail bills each bucket by its plan. Tramline makes buckets on the
 * cheapest: $1 a month for 5 GB stored and 25 GB out. Past that, storage
 * and traffic out are charged per GB at the region's overage rate. From
 * https://aws.amazon.com/lightsail/pricing/ ("Object storage", "Overage -
 * Unique to each region"), checked 2026-12-10. Lightsail's GB is AWS's:
 * 2^30 bytes.
 */
export const OVERAGE: Record<string, { stored: number; egress: number }> = {
	'us-east-1': { stored: 0.023, egress: 0.09 },
	'us-east-2': { stored: 0.023, egress: 0.09 },
	'us-west-2': { stored: 0.023, egress: 0.09 },
	'ca-central-1': { stored: 0.025, egress: 0.09 },
	'eu-central-1': { stored: 0.0245, egress: 0.09 },
	'eu-west-1': { stored: 0.023, egress: 0.09 },
	'eu-west-2': { stored: 0.024, egress: 0.09 },
	'eu-west-3': { stored: 0.024, egress: 0.09 },
	'eu-north-1': { stored: 0.023, egress: 0.09 },
	'ap-southeast-3': { stored: 0.023, egress: 0.132 },
	'ap-southeast-5': { stored: 0.023, egress: 0.108 },
	'ap-south-1': { stored: 0.025, egress: 0.1093 },
	'ap-southeast-1': { stored: 0.025, egress: 0.12 },
	'ap-southeast-2': { stored: 0.025, egress: 0.114 },
	'ap-northeast-1': { stored: 0.025, egress: 0.114 },
	'ap-northeast-2': { stored: 0.025, egress: 0.126 },
	'ap-east-1': { stored: 0.023, egress: 0.09 },
	'eu-south-2': { stored: 0.023, egress: 0.12 },
	'sa-east-1': { stored: 0.023, egress: 0.15 }
};
/** The plan Tramline puts buckets on. */
export const SMALLEST_PLAN = { monthly: 1, storedGb: 5, egressGb: 25 };
export const LIGHTSAIL_PRICES_SOURCE = 'https://aws.amazon.com/lightsail/pricing/';

/** A region not in the table is priced as us-east-1, as an estimate. */
export function lightsailPrices(region: string): StoragePrices {
	const listed = OVERAGE[region];
	const rate = listed ?? OVERAGE['us-east-1']!;
	return {
		unit: 'GiB',
		storedPerUnitMonth: rate.stored,
		egressPerUnit: rate.egress,
		base: {
			monthly: SMALLEST_PLAN.monthly,
			per: 'bucket',
			includedUnits: SMALLEST_PLAN.storedGb,
			includedEgressUnits: SMALLEST_PLAN.egressGb
		},
		...(listed === undefined && { estimate: true }),
		source: LIGHTSAIL_PRICES_SOURCE
	};
}
