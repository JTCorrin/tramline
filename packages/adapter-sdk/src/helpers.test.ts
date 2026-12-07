import { describe, expect, it } from 'vitest';
import {
	cappedHourly,
	mapConcurrent,
	pollUntil,
	ProviderError,
	sanitizeMachineName,
	TtlCache
} from './helpers';
import { throwawaySshKey } from './ssh';

describe('adapter-sdk helpers', () => {
	it('prices an hour at the monthly cap spread over 730 hours when that is lower', () => {
		// $5 a month, or $0.007 an hour: a whole month costs $5, not $5.11
		expect(cappedHourly(0.007, 5)).toBeCloseTo(5 / 730);
		expect(cappedHourly(0.006, 5)).toBe(0.006);
		expect(cappedHourly(null, 7.3)).toBeCloseTo(0.01);
		expect(cappedHourly(0.02, null)).toBe(0.02);
		expect(cappedHourly(null, null)).toBeNull();
	});

	it('sanitizes machine names in linear time', () => {
		expect(sanitizeMachineName('GPU_Box.1', { maxLength: 50 })).toBe('gpu-box-1');
		expect(sanitizeMachineName('1st')).toBe('tl-1st');
		expect(sanitizeMachineName('1st', { requireLetterStart: false })).toBe('1st');
		expect(sanitizeMachineName('---', { fallback: 'tramline-node' })).toBe('tramline-node');
	});

	it('generates valid throwaway Ed25519 and RSA OpenSSH public keys', () => {
		expect(throwawaySshKey()).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ tramline-no-login$/);
		expect(throwawaySshKey({ type: 'rsa', comment: 'custom' })).toMatch(
			/^ssh-rsa [A-Za-z0-9+/=]+ custom$/
		);
	});

	it('bounds concurrency in mapConcurrent while preserving order', async () => {
		let active = 0;
		let peak = 0;
		const out = await mapConcurrent([1, 2, 3, 4, 5, 6], 2, async (n) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise((r) => setTimeout(r, 5));
			active--;
			return n * 10;
		});
		expect(peak).toBeLessThanOrEqual(2);
		expect(out).toEqual([10, 20, 30, 40, 50, 60]);
	});

	it('retries transient errors in pollUntil and times out cleanly', async () => {
		let calls = 0;
		const value = await pollUntil(
			async () => {
				calls++;
				if (calls === 1) throw new ProviderError('temp', 503, null);
				if (calls === 2) return null;
				return 'done';
			},
			{
				pollMs: 1,
				timeoutMs: 100,
				timeoutMessage: 'timed out',
				isTransient: (e) => e instanceof ProviderError && e.status >= 500
			}
		);
		expect(value).toBe('done');
		expect(calls).toBe(3);

		await expect(
			pollUntil(async () => null, { pollMs: 1, timeoutMs: 5, timeoutMessage: 'timed out' })
		).rejects.toThrow('timed out');
	});

	it('evicts oldest entries in TtlCache and deduplicates in-flight loads', async () => {
		let clock = 1000;
		const cache = new TtlCache<number>({
			ttlMs: 100,
			failureTtlMs: 10,
			maxEntries: 2,
			now: () => clock
		});
		let loads = 0;
		const loader = (n: number) => async () => {
			loads++;
			return n;
		};
		const [a, b] = await Promise.all([cache.get('k1', loader(1)), cache.get('k1', loader(2))]);
		expect([a, b]).toEqual([1, 1]);
		expect(loads).toBe(1);

		await cache.get('k2', loader(2));
		await cache.get('k3', loader(3)); // evicts k1
		expect(await cache.get('k1', loader(99))).toBe(99);
		clock += 200;
		expect(await cache.get('k3', loader(300))).toBe(300);
	});
});
