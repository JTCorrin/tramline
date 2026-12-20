import { endpoint } from '#lib/server/api/handler.js';
import { nodes } from '#lib/server/domain/index.js';

/** Believes what the node's agent reported that was held back: a larger size, or a new WireGuard key. */
export const POST = endpoint((ctx, { params }) => nodes.confirm(ctx, params.id!), {
	scope: 'admin'
});
