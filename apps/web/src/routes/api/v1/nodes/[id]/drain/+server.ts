import { DrainNode } from '@tramline/contracts';
import { AppError, validationFailed } from '#lib/server/api/errors.js';
import { endpoint } from '#lib/server/api/handler.js';
import { moves, nodes } from '#lib/server/domain/index.js';

/**
 * Cordons the node and moves its stateless deployments to others. With
 * `{ "moveTo": nodeId }`, what that leaves (services with data, or pinned
 * here) moves there. The body is optional, as it was before there was one.
 */
export const POST = endpoint(
	async (ctx, { params, request }) => {
		const text = await request.text();
		let json: unknown = {};
		if (text.trim()) {
			try {
				json = JSON.parse(text);
			} catch {
				throw new AppError('bad_request', 'Request body must be valid JSON');
			}
		}
		const input = DrainNode.safeParse(json);
		if (!input.success) throw validationFailed(input.error);
		return input.data.moveTo
			? moves.drainTo(ctx, params.id!, input.data.moveTo)
			: nodes.drain(ctx, params.id!);
	},
	{ scope: 'admin' }
);
