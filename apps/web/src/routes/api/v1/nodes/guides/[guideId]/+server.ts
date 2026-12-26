import { UpdateNodesGuide } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { nodesGuides } from '#lib/server/domain/index.js';

export const PATCH = endpoint(
	async (ctx, event) =>
		nodesGuides.update(ctx, event.params.guideId!, await body(event, UpdateNodesGuide)),
	{ scope: 'admin' }
);

export const DELETE = endpoint((ctx, { params }) => nodesGuides.remove(ctx, params.guideId!), {
	scope: 'admin'
});
