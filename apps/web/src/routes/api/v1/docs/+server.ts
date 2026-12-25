import { endpoint } from '#lib/server/api/handler.js';
import * as docs from '#lib/server/docs/index.js';

/** Every page of the documentation. */
export const GET = endpoint(() => docs.list());
