import { endpoint } from '#lib/server/api/handler.js';
import * as templates from '#lib/server/templates/index.js';

/** One of the organization's own templates, whole: its `tramline.json`. */
export const GET = endpoint((ctx, { params }) => templates.getOwn(ctx, params.id!));
