import { AddNodesGuide } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { nodesGuides } from '#lib/server/domain/index.js';

/** The step-by-step guides on the Nodes canvas. */
export const GET = endpoint((ctx) => nodesGuides.onCanvas(ctx), { scope: 'admin' });

export const POST = endpoint(
	async (ctx, event) => nodesGuides.add(ctx, await body(event, AddNodesGuide)),
	{ scope: 'admin' }
);
