import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPolling } from './poll.js';

function fakeDoc(hidden = false) {
	const listeners = new Set<() => void>();
	return {
		hidden,
		addEventListener(_type: string, fn: EventListenerOrEventListenerObject) {
			listeners.add(fn as () => void);
		},
		removeEventListener(_type: string, fn: EventListenerOrEventListenerObject) {
			listeners.delete(fn as () => void);
		},
		setHidden(value: boolean) {
			this.hidden = value;
			for (const fn of listeners) fn();
		},
		get listenerCount() {
			return listeners.size;
		}
	};
}

describe('startPolling', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('polls on interval, supports immediate run, and cleans up', async () => {
		const doc = fakeDoc(false);
		let calls = 0;
		let lastSignal: AbortSignal | null = null;
		const stop = startPolling(
			(signal) => {
				calls++;
				lastSignal = signal;
			},
			1000,
			{ immediate: true, doc }
		);

		expect(calls).toBe(1);
		expect(doc.listenerCount).toBe(1);

		await vi.advanceTimersByTimeAsync(2500);
		expect(calls).toBe(3);

		stop();
		expect(lastSignal!.aborted).toBe(true);
		expect(doc.listenerCount).toBe(0);

		await vi.advanceTimersByTimeAsync(5000);
		expect(calls).toBe(3);
	});

	it('pauses when hidden and refreshes immediately when visible again', async () => {
		const doc = fakeDoc(true);
		let calls = 0;
		const stop = startPolling(
			() => {
				calls++;
			},
			1000,
			{ immediate: true, doc }
		);

		expect(calls).toBe(0);
		await vi.advanceTimersByTimeAsync(5000);
		expect(calls).toBe(0);

		doc.setHidden(false);
		expect(calls).toBe(1);

		doc.setHidden(true);
		await vi.advanceTimersByTimeAsync(3000);
		expect(calls).toBe(1);
		stop();
	});

	it('skips overlapping ticks while a request is in flight', async () => {
		let release!: () => void;
		let calls = 0;
		const stop = startPolling(
			() =>
				new Promise<void>((resolve) => {
					calls++;
					release = resolve;
				}),
			1000,
			{ immediate: true, doc: null }
		);

		expect(calls).toBe(1);
		await vi.advanceTimersByTimeAsync(3500);
		expect(calls).toBe(1);

		release();
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(1000);
		expect(calls).toBe(2);
		stop();
	});
});
