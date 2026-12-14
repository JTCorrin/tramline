import { ResizeNode } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { nodes } from '#lib/server/domain/index.js';

/** Moves a machine Tramline created to another size; it's stopped and started to do it. */
export const POST = endpoint(
	async (ctx, event) => nodes.resize(ctx, event.params.id!, await body(event, ResizeNode)),
	{ scope: 'admin' }
);
