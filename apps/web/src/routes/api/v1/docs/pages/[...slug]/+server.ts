import { endpoint } from '#lib/server/api/handler.js';
import * as docs from '#lib/server/docs/index.js';

/** One page's Markdown. */
export const GET = endpoint((_ctx, { params }) => docs.get(params.slug!));
