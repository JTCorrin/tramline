import { ResizeNodeDisk } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { nodes } from '#lib/server/domain/index.js';

/** Grows the disk of a machine Tramline created; it restarts to use the room. */
export const POST = endpoint(
	async (ctx, event) => nodes.resizeDisk(ctx, event.params.id!, await body(event, ResizeNodeDisk)),
	{ scope: 'admin' }
);
