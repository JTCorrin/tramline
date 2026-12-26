import { AdapterError, ProviderError } from '@tramline/adapter-sdk';

/**
 * A small client for Vultr's API v2: the account's API key as a bearer
 * token, JSON in and out, so nothing beyond Node is needed.
 */

export const API = 'https://api.vultr.com/v2/';

export interface ClientOptions {
	fetch?: typeof fetch;
	/** How often to check on an instance that's changing; tests make it fast. */
	pollMs?: number;
	/** How long `createNode` waits for the address before returning without it. */
	addressTimeoutMs?: number;
	/** How long to wait for an instance to be gone, or in its new firewall group. */
	changeTimeoutMs?: number;
}

/** A Vultr error. Vultr gives a message and the HTTP status, no error code. */
export class VultrError extends ProviderError {}

interface Page {
	meta?: { links?: { next?: string | null } };
}

/** Lists come up to this many a page (Vultr allows 500). */
const PER_PAGE = 100;

export class VultrClient {
	readonly #fetch: typeof fetch;

	constructor(
		private apiKey: string,
		options: ClientOptions = {}
	) {
		this.#fetch = options.fetch ?? fetch;
	}

	/** An API call; `path` is relative to `/v2/`. */
	async call<T>(method: string, path: string, body?: unknown): Promise<T> {
		let response: Response;
		try {
			response = await this.#fetch(`${API}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${this.apiKey}`,
					...(body === undefined ? {} : { 'content-type': 'application/json' })
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: 'error',
				signal: AbortSignal.timeout(60_000)
			});
		} catch (error) {
			throw new AdapterError(
				`Couldn’t reach Vultr: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		// DELETE and PATCH answer 204 with no body
		const parsed = (await response.json().catch(() => null)) as { error?: string } | null;
		if (!response.ok) {
			const message =
				typeof parsed?.error === 'string' && parsed.error
					? parsed.error
					: `HTTP ${response.status}`;
			throw new VultrError(explain(response.status, message, path), response.status, null);
		}
		return parsed as T;
	}

	get<T>(path: string) {
		return this.call<T>('GET', path);
	}

	/**
	 * Every item of a list, over every page; `path` may already have a query.
	 * Vultr pages with a cursor: `meta.links.next` is passed back as `cursor`.
	 */
	async list<T>(path: string, key: string): Promise<T[]> {
		const items: T[] = [];
		const join = path.includes('?') ? '&' : '?';
		let cursor = '';
		for (let pages = 1; ; pages++) {
			if (pages > 200) throw new AdapterError(`Vultr ${path} exceeded 200 pages`);
			const result: Page & Record<string, unknown> = await this.get(
				`${path}${join}per_page=${PER_PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
			);
			items.push(...((result[key] as T[] | undefined) ?? []));
			cursor = result.meta?.links?.next ?? '';
			if (!cursor) return items;
		}
	}
}

/** Vultr's messages, with what to do about the usual ones. */
function explain(status: number, message: string, path: string) {
	if (status === 401) {
		return `Vultr rejected the API key (${message}). Check you copied all of it, and that Access Control on the API page lets in the address Tramline connects from.`;
	}
	if (status === 403) {
		return `Vultr refused: ${message}. The key’s user may not be allowed to manage instances or firewalls.`;
	}
	if (status === 429) {
		return 'Vultr’s rate limit was reached. Wait a moment, then try again.';
	}
	// Vultr doesn't document how many firewall groups an account can have, or its message
	if (path.startsWith('firewalls') && /limit|maximum|quota|too many/i.test(message)) {
		return `The account has reached a Vultr limit: ${message}. Each instance with public ports needs a firewall group of its own: delete groups you don’t use, or ask Vultr to raise the limit.`;
	}
	if (/limit/i.test(message)) {
		return `The account has reached a Vultr limit: ${message}. Pick a smaller size, or ask Vultr to raise the limit.`;
	}
	return `Vultr: ${message}`;
}
