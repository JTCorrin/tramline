import { expect, it } from 'vitest';
import { Holds } from './holds';

it('keeps a container stopped until everything that wanted it stopped is done', () => {
	const held = new Holds();
	held.hold('move_1', ['a', 'b']);
	held.hold('rst_1', ['a']);
	held.hold('rst_2', []);
	expect(held.size).toBe(2);

	// one that never held anything, e.g. a restore whose download failed
	expect(held.release('rst_2')).toBe(false);
	expect(held.release('rst_1')).toBe(true);
	expect(held.has('a')).toBe(true);
	expect(held.release('move_1')).toBe(true);
	expect(held.has('a')).toBe(false);
	expect(held.size).toBe(0);
});
