import { endpoint } from '#lib/server/api/handler.js';
import { guides, nodesGuides } from '#lib/server/domain/index.js';

/**
 * The step-by-step guides; with `?environmentId=`, which ones fit its canvas.
 * `?canvas=nodes` is only those for the Nodes canvas, and which ones fit that.
 */
export const GET = endpoint((ctx, { url }) =>
	url.searchParams.get('canvas') === 'nodes'
		? nodesGuides.list(ctx)
		: guides.list(ctx, url.searchParams.get('environmentId') ?? undefined)
);
