import { describe, expect, it } from 'vitest';
import {
	cappedHourly,
	mapConcurrent,
	pollUntil,
	ProviderError,
	resizeStopped,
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

	describe('resizing a machine that has to be off', () => {
		const run = (fails: Partial<Record<'stop' | 'change' | 'undo' | 'start', number>> = {}) => {
			const steps: string[] = [];
			const step = (name: 'stop' | 'change' | 'undo' | 'start') => async () => {
				steps.push(name);
				if ((fails[name] ?? 0) > 0) {
					fails[name]!--;
					throw new Error(`no ${name}`);
				}
			};
			const done = resizeStopped({
				name: 'box',
				stop: step('stop'),
				change: step('change'),
				undo: step('undo'),
				start: step('start'),
				retryMs: 1
			});
			return { steps, done };
		};

		it('stops, changes and starts it, asking again when it does not start', async () => {
			const { steps, done } = run({ start: 2 });
			await done;
			expect(steps).toEqual(['stop', 'change', 'start', 'start', 'start']);
		});

		it('starts it again whichever step fails', async () => {
			const stop = run({ stop: 1 });
			await expect(stop.done).rejects.toThrow('no stop. box is running at its old size.');
			expect(stop.steps).toEqual(['stop', 'start']);
			const change = run({ change: 1 });
			await expect(change.done).rejects.toThrow('no change. box is running at its old size.');
			expect(change.steps).toEqual(['stop', 'change', 'start']);
		});

		it('goes back to the old size when it will not start at the new one', async () => {
			const { steps, done } = run({ start: 3 });
			await expect(done).rejects.toThrow('no start. box is running at its old size.');
			expect(steps.slice(-2)).toEqual(['undo', 'start']);
		});

		it('says so when it may be off, or its size is unknown', async () => {
			await expect(run({ change: 1, start: 9 }).done).rejects.toThrow(/may be switched off/);
			await expect(run({ start: 3, undo: 1 }).done).rejects.toThrow(/may have its new size/);
		});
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
