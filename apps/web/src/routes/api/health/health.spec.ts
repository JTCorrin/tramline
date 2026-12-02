import { db } from '#lib/server/db/index.js';
import { describe, expect, it, vi } from 'vitest';
import { GET } from './+server';

describe('GET /api/health', () => {
	it('returns 200 ok when SQLite is reachable', async () => {
		const res = await GET({} as Parameters<typeof GET>[0]);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.json()).toEqual({ ok: true });
	});

	it('returns 503 when the database check fails', async () => {
		const spy = vi.spyOn(db.$client, 'prepare').mockImplementationOnce(() => {
			throw new Error('disk unavailable');
		});
		try {
			const res = await GET({} as Parameters<typeof GET>[0]);
			expect(res.status).toBe(503);
			expect(await res.json()).toEqual({ ok: false });
		} finally {
			spy.mockRestore();
		}
	});
});
