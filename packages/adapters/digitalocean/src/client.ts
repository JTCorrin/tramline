import { AdapterError, ProviderError } from '@tramline/adapter-sdk';

/**
 * A small client for DigitalOcean's API v2: a personal access token as a
 * bearer token, JSON in and out, so nothing beyond Node is needed.
 */

export const API = 'https://api.digitalocean.com/v2/';

/** The most DigitalOcean returns a page. */
export const PER_PAGE = 200;

export interface ClientOptions {
	fetch?: typeof fetch;
	/** How often to check a running action; tests make it fast. */
	pollMs?: number;
	actionTimeoutMs?: number;
	/** How long DigitalOcean may take to put a firewall's changes on its Droplet. */
	firewallTimeoutMs?: number;
}

/** A DigitalOcean error, with the `id` DigitalOcean gives (`not_found`, `unprocessable_entity`, …). */
export class DigitalOceanError extends ProviderError {}

export interface Action {
	id: number;
	type?: string;
	status: 'in-progress' | 'completed' | 'errored';
}

interface Page {
	links?: { pages?: { next?: string } };
}

export class DigitalOceanClient {
	readonly #fetch: typeof fetch;

	constructor(
		private token: string,
		private options: ClientOptions = {}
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
					authorization: `Bearer ${this.token}`,
					...(body === undefined ? {} : { 'content-type': 'application/json' })
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: 'error',
				signal: AbortSignal.timeout(60_000)
			});
		} catch (error) {
			throw new AdapterError(
				`Couldn’t reach DigitalOcean: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		// DELETE and firewall changes answer 204 with no body
		const parsed = (await response.json().catch(() => null)) as {
			id?: string;
			message?: string;
		} | null;
		if (!response.ok) {
			const code = parsed?.id ?? null;
			throw new DigitalOceanError(
				explain(response.status, parsed?.message ?? `HTTP ${response.status}`),
				response.status,
				code
			);
		}
		return parsed as T;
	}

	get<T>(path: string) {
		return this.call<T>('GET', path);
	}

	/**
	 * Every item of a list, over every page; `path` may already have a query.
	 * Pages are asked for by number rather than by following `links.pages.next`,
	 * so a link can never send the token anywhere else.
	 */
	async list<T>(path: string, key: string): Promise<T[]> {
		const items: T[] = [];
		const join = path.includes('?') ? '&' : '?';
		for (let page = 1; ; page++) {
			if (page > 200) throw new AdapterError(`DigitalOcean ${path} exceeded 200 pages`);
			const result: Page & Record<string, unknown> = await this.get(
				`${path}${join}per_page=${PER_PAGE}&page=${page}`
			);
			const found = (result[key] as T[] | undefined) ?? [];
			items.push(...found);
			if (!result.links?.pages?.next || !found.length) return items;
		}
	}

	/** Waits for an action to finish, and fails when it errors. */
	async wait(id: number | undefined, what: string) {
		if (id === undefined) return;
		const deadline = Date.now() + (this.options.actionTimeoutMs ?? 10 * 60_000);
		for (;;) {
			const { action } = await this.get<{ action: Action }>(`actions/${id}`);
			if (action.status === 'completed') return;
			if (action.status === 'errored') {
				throw new DigitalOceanError(`DigitalOcean couldn’t ${what}`, 400, 'action_errored');
			}
			if (Date.now() > deadline) throw new AdapterError(`DigitalOcean took too long to ${what}`);
			await new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 3_000));
		}
	}
}

/** DigitalOcean's messages, with what to do about the usual ones. */
function explain(status: number, message: string) {
	if (status === 401) {
		return 'DigitalOcean rejected the API token. Check you copied all of it, and that it hasn’t expired or been deleted.';
	}
	if (status === 403) {
		return `DigitalOcean refused: ${message}. The token may be read-only or missing a scope: create one with Full Access, or with the custom scopes in docs/adapters/digitalocean.md.`;
	}
	if (status === 429) {
		return 'DigitalOcean’s rate limit was reached (5,000 requests an hour, 250 a minute). Wait a few minutes, then try again.';
	}
	if (/droplet limit/i.test(message)) {
		return `The account has reached its DigitalOcean Droplet limit: ${message}. Remove a Droplet, or ask DigitalOcean to raise the limit.`;
	}
	if (status === 422 && /not available|unavailable/i.test(message)) {
		return `That size isn’t available in this region right now (${message}). Try another size or region.`;
	}
	return `DigitalOcean: ${message}`;
}
