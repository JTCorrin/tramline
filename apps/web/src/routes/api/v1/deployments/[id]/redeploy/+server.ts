import { RedeployOptions } from '@tramline/contracts';
import { AppError, validationFailed } from '#lib/server/api/errors.js';
import { endpoint } from '#lib/server/api/handler.js';
import { deployments } from '#lib/server/domain/index.js';

/**
 * Queues a copy of this deployment: a restart for the latest, a rollback for
 * older ones. `{ "rebuild": true }` builds its commit again instead of reusing
 * the image. The body is optional, as it was before there were options.
 */
export const POST = endpoint(
	async (ctx, event) => {
		const text = await event.request.text();
		let json: unknown = {};
		if (text.trim()) {
			try {
				json = JSON.parse(text);
			} catch {
				throw new AppError('bad_request', 'Request body must be valid JSON');
			}
		}
		const options = RedeployOptions.safeParse(json);
		if (!options.success) throw validationFailed(options.error);
		return deployments.redeploy(ctx, event.params.id!, options.data);
	},
	{ scope: 'deploy' }
);
