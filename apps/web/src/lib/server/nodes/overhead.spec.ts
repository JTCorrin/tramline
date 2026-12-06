import { describe, expect, it } from 'vitest';
import { SYSTEM_MEMORY_MB, usableMemoryMb } from './overhead';

describe('usableMemoryMb', () => {
	it('keeps back at least the system share on small machines', () => {
		expect(usableMemoryMb(512)).toBe(512 - SYSTEM_MEMORY_MB);
		expect(usableMemoryMb(1024)).toBe(768);
		expect(usableMemoryMb(128)).toBe(0);
	});

	it('keeps back a tenth of larger machines, as pools always have', () => {
		expect(usableMemoryMb(4096)).toBe(4096 - 410);
		expect(usableMemoryMb(65_536)).toBe(65_536 - 6554);
	});
});
