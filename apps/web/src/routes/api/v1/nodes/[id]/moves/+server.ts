import { endpoint } from '#lib/server/api/handler.js';
import { moves } from '#lib/server/domain/index.js';

/** Services moving to or from this node, and those that moved lately. */
export const GET = endpoint((ctx, { params }) => moves.listMoves(ctx, params.id!), {
	scope: 'admin'
});
