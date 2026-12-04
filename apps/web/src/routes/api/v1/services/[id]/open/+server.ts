import { z } from 'zod';
import { body, endpoint } from '#lib/server/api/handler.js';
import { open } from '#lib/server/domain/index.js';

const OpenService = z.object({ environmentId: z.string() }).strict();

/**
 * Opens a private service for the person signed in: its address with a key of
 * their own, good for 12 hours. Not for API tokens: a key is for a browser.
 */
export const POST = endpoint(
	async (ctx, event) =>
		open.open(ctx, event.params.id!, (await body(event, OpenService)).environmentId),
	{ session: true }
);
