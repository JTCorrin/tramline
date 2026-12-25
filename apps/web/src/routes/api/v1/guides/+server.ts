import { endpoint } from '#lib/server/api/handler.js';
import { guides } from '#lib/server/domain/index.js';

/** Every step-by-step guide; with `?environmentId=`, which ones fit its canvas. */
export const GET = endpoint((ctx, { url }) =>
	guides.list(ctx, url.searchParams.get('environmentId') ?? undefined)
);
