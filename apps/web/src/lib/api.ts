import { createClient } from '@tramline/client';

const defaultClient = createClient({ baseUrl: '/api/v1' });

/**
 * The Tramline API client for this app. In `load` functions pass SvelteKit's
 * `fetch` so requests carry the session cookie during SSR.
 */
export const api = (fetch?: typeof globalThis.fetch) =>
	fetch ? createClient({ baseUrl: '/api/v1', fetch }) : defaultClient;

export { ApiError } from '@tramline/client';
