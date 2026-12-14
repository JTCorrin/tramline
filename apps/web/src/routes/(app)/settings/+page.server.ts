import { secrets } from '#lib/server/api/handler.js';
import { db } from '#lib/server/db/index.js';
import { admins } from '#lib/server/domain/index.js';
import { settings } from '#lib/server/settings.server.js';
import type { PageServerLoad } from './$types';

/**
 * The audience GitHub Actions workflows request tokens for (this install's
 * address), and whether you can create admin tokens.
 */
export const load: PageServerLoad = async ({ parent }) => {
	const { user } = await parent();
	const ctx = { db, secrets, settings, userId: user.id, organizationId: '' };
	return {
		oidcAudience: settings.publicUrl ? new URL(settings.publicUrl).origin : null,
		installAdmin: admins.isInstallAdmin(ctx)
	};
};
