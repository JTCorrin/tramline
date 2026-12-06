import { Template } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import * as templates from '#lib/server/templates/index.js';

/** The template gallery: Tramline's own, then the organization's. */
export const GET = endpoint((ctx) => templates.list(ctx));

/**
 * Saves a template (a `tramline.json`) for the organization: one exported
 * from an environment, or written by hand. Saving over one of the same id
 * replaces it, a version on.
 */
export const POST = endpoint(async (ctx, event) => {
	const input = await body(event, Template);
	return templates.saveOwn(ctx, input);
});
