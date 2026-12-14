import { endpoint } from '#lib/server/api/handler.js';
import { nodes } from '#lib/server/domain/index.js';

/** The sizes a machine Tramline created could move to, priced, with why not for each it can't. */
export const GET = endpoint((ctx, { params }) => nodes.sizes(ctx, params.id!), {
	scope: 'admin'
});
