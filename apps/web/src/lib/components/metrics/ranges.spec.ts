import { describe, expect, it } from 'vitest';
import { METRIC_RANGE_MS } from './ranges.js';

describe('METRIC_RANGE_MS', () => {
	it('maps metric ranges to ascending millisecond windows', () => {
		expect(METRIC_RANGE_MS['1h']).toBe(3600_000);
		expect(METRIC_RANGE_MS['6h']).toBe(6 * 3600_000);
		expect(METRIC_RANGE_MS['24h']).toBe(86_400_000);
		expect(METRIC_RANGE_MS['7d']).toBe(7 * 86_400_000);
		expect(METRIC_RANGE_MS['30d']).toBe(30 * 86_400_000);
	});
});
