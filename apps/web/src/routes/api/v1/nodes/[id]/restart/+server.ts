import { endpoint } from '#lib/server/api/handler.js';
import { nodes } from '#lib/server/domain/index.js';

/** Restarts the machine behind a node, through the provider that created it. */
export const POST = endpoint((ctx, { params }) => nodes.restart(ctx, params.id!), {
	scope: 'admin'
});
