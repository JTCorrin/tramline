import { endpoint } from '#lib/server/api/handler.js';
import { nodes } from '#lib/server/domain/index.js';

/**
 * Replaces the node's token: the old one stops working now, and the response
 * holds the only copy of the one-time token that enrolls the machine again.
 * Like join tokens, only from a signed-in session.
 */
export const POST = endpoint(
	(ctx, event) => nodes.replaceToken(ctx, event.params.id!, event.url.origin),
	{ session: true }
);
