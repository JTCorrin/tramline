import { InstallUpdate } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import * as updates from '#lib/server/updates/index.js';

/** The version running, the latest release, and how the latest update went. */
export const GET = endpoint((ctx) => updates.status(ctx));

/** Updates Tramline to the latest release; it restarts on it within a few minutes. */
export const POST = endpoint(async (ctx, event) =>
	updates.install(ctx, await body(event, InstallUpdate))
);
