import { endpoint } from '#lib/server/api/handler.js';
import * as docs from '#lib/server/docs/index.js';

/** Searches the documentation for `?q=`. */
export const GET = endpoint((_ctx, { url }) =>
	docs.search((url.searchParams.get('q') ?? '').slice(0, 200))
);
