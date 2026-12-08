import { endpoint } from '#lib/server/api/handler.js';
import * as updates from '#lib/server/updates/index.js';

/** Asks GitHub for the latest release now. */
export const POST = endpoint((ctx) => updates.check(ctx));
