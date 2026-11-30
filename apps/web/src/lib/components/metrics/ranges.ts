import type { MetricRange } from '@tramline/contracts';

/** Duration in milliseconds for each metrics chart time range. */
export const METRIC_RANGE_MS: Record<MetricRange, number> = {
	'1h': 3600_000,
	'6h': 6 * 3600_000,
	'24h': 86_400_000,
	'7d': 7 * 86_400_000,
	'30d': 30 * 86_400_000
};
