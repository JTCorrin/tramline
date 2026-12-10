import { describe, expect, it } from 'vitest';
import { buildFloorMb, buildMemoryMb, roomToBuild } from './build-memory';

describe('build memory', () => {
	it('gives a build what is left for work, between the minimum and the ceiling', () => {
		expect(buildMemoryMb(2048, 0)).toBe(1792);
		expect(buildMemoryMb(2048, 1000)).toBe(792);
		expect(buildMemoryMb(2048, 2000)).toBe(512);
		expect(buildMemoryMb(32_768, 0)).toBe(4096);
	});

	it('lets a machine too small for 1 GB build with all the room it has', () => {
		expect(buildFloorMb(8192)).toBe(1024);
		expect(buildFloorMb(1024)).toBe(768);
		expect(buildFloorMb(512)).toBe(256);
		expect(roomToBuild(512, 0)).toBe(true);
		expect(roomToBuild(1024, 0)).toBe(true);
		expect(roomToBuild(1024, 100)).toBe(false);
		expect(roomToBuild(4096, 2500)).toBe(true);
		expect(roomToBuild(4096, 2700)).toBe(false);
	});
});
