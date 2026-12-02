import { db } from '#lib/server/db/index.js';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

/** Unauthenticated liveness/readiness check for Docker HEALTHCHECK and deploy smoke tests. */
export const GET: RequestHandler = () => {
	try {
		db.$client.prepare('SELECT 1').get();
		return json({ ok: true }, { headers: { 'cache-control': 'no-store' } });
	} catch {
		return json({ ok: false }, { status: 503, headers: { 'cache-control': 'no-store' } });
	}
};
