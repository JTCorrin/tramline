import { MoveServices } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { moves } from '#lib/server/domain/index.js';

/**
 * Moves services from this node to another: those without data with no
 * downtime, those with data once it's copied over the mesh. `dryRun` only
 * says what would happen.
 */
export const POST = endpoint(
	async (ctx, event) => moves.moveServices(ctx, event.params.id!, await body(event, MoveServices)),
	{ scope: 'admin' }
);
