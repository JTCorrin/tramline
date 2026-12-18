import { UpdatePreviewSettings } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { previews } from '#lib/server/domain/index.js';

export const GET = endpoint((ctx, { params }) => previews.get(ctx, params.id!));

/** Webhooks deploy previews as whoever turns them on, so this needs a signed-in user. */
export const PUT = endpoint(
	async (ctx, event) =>
		previews.set(ctx, event.params.id!, await body(event, UpdatePreviewSettings)),
	{ session: true }
);

export const DELETE = endpoint((ctx, { params }) => previews.disable(ctx, params.id!));
