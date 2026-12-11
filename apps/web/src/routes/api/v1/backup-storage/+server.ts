import { SaveAnyBackupStorage } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { backups } from '#lib/server/domain/index.js';
import { isManager } from '#lib/server/domain/access.js';
import { controlPlaneBackups } from '#lib/server/backups/config.server.js';
import { controlPlaneBackupStatus } from '#lib/server/backups/control-plane-jobs.js';

export const GET = endpoint(
	(ctx) => {
		const canManage = isManager(ctx);
		return {
			storage: backups.getStorage(ctx),
			canManage,
			// bucket services on canvases, which backups can go to instead
			buckets: canManage ? backups.canvasBuckets(ctx) : [],
			// the install's own backups: status only, for those who manage settings
			controlPlane: canManage
				? controlPlaneBackupStatus(ctx.db, controlPlaneBackups.bucket !== null)
				: null
		};
	},
	{ session: true }
);

/**
 * Saves the organization's bucket: one set up by hand (omit the secret to
 * keep the saved one), or a bucket service on a canvas.
 */
export const PUT = endpoint(
	async (ctx, event) => backups.saveStorage(ctx, await body(event, SaveAnyBackupStorage)),
	{ session: true }
);

export const DELETE = endpoint((ctx) => backups.removeStorage(ctx), { session: true });
