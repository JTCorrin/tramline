import { describe, expect, it } from 'vitest';
import { confirmAction, resolveConfirm, subscribeConfirm, type ActiveConfirm } from './confirm.js';

describe('confirmAction', () => {
	it('resolves to false when no host is subscribed', async () => {
		expect(await confirmAction({ title: 'Delete?', description: 'Gone forever.' })).toBe(false);
	});

	it('queues requests sequentially and ignores stale resolve calls', async () => {
		const seen: (ActiveConfirm | null)[] = [];
		const unsubscribe = subscribeConfirm((next) => seen.push(next));
		expect(seen).toEqual([null]);

		const first = confirmAction({ title: 'First', description: 'One' });
		const second = confirmAction({ title: 'Second', description: 'Two', destructive: true });

		const firstActive = seen.at(-1)!;
		expect(firstActive.title).toBe('First');

		// Stale / wrong id is ignored
		resolveConfirm(firstActive.id + 999, false);
		expect(seen.at(-1)?.id).toBe(firstActive.id);

		resolveConfirm(firstActive.id, true);
		expect(await first).toBe(true);

		const secondActive = seen.at(-1)!;
		expect(secondActive.title).toBe('Second');
		resolveConfirm(secondActive.id, false);
		expect(await second).toBe(false);
		expect(seen.at(-1)).toBeNull();

		unsubscribe();
	});

	it('cancels pending requests when the last subscriber unmounts', async () => {
		const unsubscribe = subscribeConfirm(() => {});
		const pending = confirmAction({ title: 'Pending', description: 'Wait' });
		unsubscribe();
		expect(await pending).toBe(false);
	});
});
