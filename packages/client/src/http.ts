import type { ApiErrorBody, ErrorCode } from '@tramline/contracts';

export type Query = { [key: string]: string | number | boolean | null | undefined };

export interface ClientOptions {
	/** Base URL of the API, e.g. `/api/v1` in the browser or `https://tramline.example.com/api/v1` from the CLI. */
	baseUrl: string;
	/** Defaults to the global `fetch`. Pass SvelteKit's `event.fetch` during SSR. */
	fetch?: typeof fetch;
	/** API token for non-browser clients. Browser requests authenticate with the session cookie. */
	token?: string;
	/** Request timeout in milliseconds (default 30s; 0 disables). */
	timeoutMs?: number;
	/** Optional caller abort signal. */
	signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** Encodes a single URL path segment, rejecting empty or dot-traversal segments. */
export function seg(value: string) {
	if (!value || value === '.' || value === '..') {
		throw new ApiError(400, { code: 'bad_request', message: 'Invalid path parameter' });
	}
	return encodeURIComponent(value);
}

/** Thrown for every non-2xx response, carrying the API error envelope. */
export class ApiError extends Error {
	readonly status: number;
	readonly code: ErrorCode;
	readonly issues: ApiErrorBody['error']['issues'];

	constructor(status: number, body: ApiErrorBody['error']) {
		super(body.message);
		this.name = 'ApiError';
		this.status = status;
		this.code = body.code;
		this.issues = body.issues;
	}
}

export interface Http {
	get<T>(path: string, query?: Query): Promise<T>;
	post<T>(path: string, body?: unknown): Promise<T>;
	patch<T>(path: string, body: unknown): Promise<T>;
	put<T>(path: string, body: unknown): Promise<T>;
	delete<T>(path: string, body?: unknown): Promise<T>;
	/** PUTs raw bytes (not JSON) with their content type. */
	upload<T>(path: string, body: Blob | Uint8Array, contentType: string, query?: Query): Promise<T>;
}

/** A body sent as it is, not as JSON. */
interface RawBody {
	raw: Blob | Uint8Array;
	contentType: string;
}

export function createHttp(options: ClientOptions): Http {
	const baseUrl = options.baseUrl.replace(/\/+$/, '');
	if (options.token !== undefined && /[\s\0]/.test(options.token)) {
		throw new ApiError(400, {
			code: 'bad_request',
			message: 'API token cannot contain whitespace'
		});
	}
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	async function request<T>(
		method: string,
		path: string,
		body?: unknown,
		query?: Query,
		raw?: RawBody
	) {
		const fetcher = options.fetch ?? globalThis.fetch;
		const headers: Record<string, string> = { accept: 'application/json' };
		if (raw) headers['content-type'] = raw.contentType;
		else if (body !== undefined) headers['content-type'] = 'application/json';
		if (options.token) headers.authorization = `Bearer ${options.token}`;

		const signals: AbortSignal[] = [];
		if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
		if (options.signal) signals.push(options.signal);
		const signal =
			signals.length > 1 ? AbortSignal.any(signals) : signals.length === 1 ? signals[0] : undefined;

		const response = await fetcher(baseUrl + path + toSearch(query), {
			method,
			headers,
			body: raw ? (raw.raw as BodyInit) : body === undefined ? undefined : JSON.stringify(body),
			...(signal ? { signal } : {})
		});

		if (response.status === 204) return undefined as T;

		let data: unknown;
		let parsedJson = true;
		try {
			data = await response.json();
		} catch {
			parsedJson = false;
			data = null;
		}
		if (!response.ok) {
			throw new ApiError(
				response.status,
				isErrorBody(data)
					? data.error
					: { code: 'internal', message: `Request failed with status ${response.status}` }
			);
		}
		if (!parsedJson) {
			throw new ApiError(response.status, {
				code: 'internal',
				message: 'Server returned an invalid JSON response'
			});
		}
		return data as T;
	}

	return {
		get: (path, query) => request('GET', path, undefined, query),
		post: (path, body) => request('POST', path, body ?? {}),
		patch: (path, body) => request('PATCH', path, body),
		put: (path, body) => request('PUT', path, body),
		delete: (path, body) => request('DELETE', path, body),
		upload: (path, body, contentType, query) =>
			request('PUT', path, undefined, query, { raw: body, contentType })
	};
}

function toSearch(query?: Query) {
	if (!query) return '';
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query)) {
		if (value !== undefined && value !== null) params.set(key, String(value));
	}
	const search = params.toString();
	return search ? `?${search}` : '';
}

function isErrorBody(data: unknown): data is ApiErrorBody {
	return (
		typeof data === 'object' &&
		data !== null &&
		'error' in data &&
		typeof (data as ApiErrorBody).error?.message === 'string'
	);
}
