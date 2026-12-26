import { AdapterError, ProviderError } from '@tramline/adapter-sdk';

/**
 * A small client for the Linode API v4 (Akamai Cloud): a personal access
 * token as a bearer token, JSON in and out, so nothing beyond Node is needed.
 */

export const API = 'https://api.linode.com/v4/';

/** Linode allows 25 to 500 items a page. */
export const PAGE_SIZE = 500;

export interface ClientOptions {
	fetch?: typeof fetch;
	/** How often to check whether a deleted Linode is gone; tests make it fast. */
	pollMs?: number;
	/** How long `destroyNode` waits for that before it deletes the Linode's own firewall. */
	goneTimeoutMs?: number;
}

/** A Linode error, with the field it's about when Linode names one. */
export class LinodeError extends ProviderError {}

interface Page<T> {
	data?: T[];
	page?: number;
	pages?: number;
}

export class LinodeClient {
	readonly #fetch: typeof fetch;

	constructor(
		private token: string,
		options: ClientOptions = {}
	) {
		this.#fetch = options.fetch ?? fetch;
	}

	/**
	 * An API call; `path` is relative to `/v4/`. `filter` becomes the
	 * `X-Filter` header, Linode's way of filtering lists.
	 */
	async call<T>(
		method: string,
		path: string,
		body?: unknown,
		filter?: Record<string, unknown>
	): Promise<T> {
		let response: Response;
		try {
			response = await this.#fetch(`${API}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${this.token}`,
					...(body === undefined ? {} : { 'content-type': 'application/json' }),
					...(filter ? { 'x-filter': JSON.stringify(filter) } : {})
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: 'error',
				signal: AbortSignal.timeout(60_000)
			});
		} catch (error) {
			throw new AdapterError(
				`Couldn’t reach Linode: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		const parsed = (await response.json().catch(() => null)) as {
			errors?: { reason?: string; field?: string }[];
		} | null;
		if (!response.ok) {
			const first = parsed?.errors?.[0];
			const reason = parsed?.errors
				?.map((e) => (e.field ? `${e.field}: ${e.reason}` : e.reason))
				.filter(Boolean)
				.join('; ');
			throw new LinodeError(
				explain(response.status, reason || `HTTP ${response.status}`, path),
				response.status,
				first?.field ?? null
			);
		}
		return parsed as T;
	}

	get<T>(path: string, filter?: Record<string, unknown>) {
		return this.call<T>('GET', path, undefined, filter);
	}

	/** Every item of a list, over every page; `path` may already have a query. */
	async list<T>(path: string, filter?: Record<string, unknown>): Promise<T[]> {
		const items: T[] = [];
		const join = path.includes('?') ? '&' : '?';
		for (let page = 1, pages = 1; page <= pages; page++) {
			if (page > 200) throw new AdapterError(`Linode ${path} exceeded 200 pages`);
			const result = await this.get<Page<T>>(
				`${path}${join}page=${page}&page_size=${PAGE_SIZE}`,
				filter
			);
			items.push(...(result.data ?? []));
			pages = result.pages ?? 1;
		}
		return items;
	}
}

/** Linode's messages, with what to do about the usual ones. */
function explain(status: number, reason: string, path: string) {
	if (status === 401) {
		return 'Linode rejected the personal access token. Check you copied all of it, and that it hasn’t expired or been revoked.';
	}
	if (status === 403) {
		return `Linode refused: ${reason}. The token needs Read/Write for Linodes and Firewalls (and Object Storage, for buckets): create one under My Profile → API Tokens.`;
	}
	if (status === 429) {
		return 'Linode’s rate limit was reached. Wait a minute, then try again.';
	}
	// Linode doesn't document how many firewalls an account can have, or its message
	if (path === 'networking/firewalls' && /limit|maximum|quota|too many/i.test(reason)) {
		return `The account has reached a Linode limit: ${reason}. Each Linode with public ports needs a Cloud Firewall of its own: delete firewalls you don’t use, or ask Linode’s support to raise the limit.`;
	}
	return `Linode: ${reason}`;
}
