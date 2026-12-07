import { endpoint } from '#lib/server/api/handler.js';
import * as templates from '#lib/server/templates/index.js';

export const GET = endpoint((ctx, { params }) => templates.get(ctx, params.id!));

/** Deletes one of the organization's own templates. What it installed stays. */
export const DELETE = endpoint((ctx, { params }) => {
	templates.removeOwn(ctx, params.id!);
});
