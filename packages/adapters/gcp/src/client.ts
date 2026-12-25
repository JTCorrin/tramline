import { AdapterError, pollUntil, ProviderError } from '@tramline/adapter-sdk';
import { createHash, createSign } from 'node:crypto';

/**
 * A small client for the Compute Engine API (and the Cloud Billing catalog,
 * for prices), signed in as a service account:
 * the key signs a JWT that Google's token endpoint exchanges for an access
 * token (an hour long), so nothing beyond Node is needed.
 */

export interface ServiceAccountKey {
	project_id: string;
	client_email: string;
	private_key: string;
	token_uri?: string;
}

export const TOKEN_URI = 'https://oauth2.googleapis.com/token';
export const COMPUTE = 'https://compute.googleapis.com/compute/v1/';
const COMPUTE_ORIGIN = new URL(COMPUTE).origin;
/** The public price catalog; reading it needs no role, only the API turned on. */
export const BILLING = 'https://cloudbilling.googleapis.com/v1/';
const BILLING_ORIGIN = new URL(BILLING).origin;
/** Cloud Storage, IAM (bucket keys' service accounts) and Cloud Monitoring (bucket sizes). */
export const STORAGE = 'https://storage.googleapis.com/storage/v1/';
export const IAM = 'https://iam.googleapis.com/v1/';
export const MONITORING = 'https://monitoring.googleapis.com/v3/';
/** The APIs buckets use, each limited to its own path. */
const STORAGE_APIS = [STORAGE, IAM, MONITORING].map((url) => new URL(url));
export const SCOPE = [
	'https://www.googleapis.com/auth/compute',
	'https://www.googleapis.com/auth/cloud-billing.readonly'
].join(' ');
/**
 * Buckets' calls get a token of their own: IAM has no narrower scope than
 * this, so the service account's roles are what limit it.
 */
export const STORAGE_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

export interface ClientOptions {
	fetch?: typeof fetch;
	/** How often to check a running operation; tests make it fast. */
	pollMs?: number;
	operationTimeoutMs?: number;
}

/** A Google API error, with the reason Google gives (`notFound`, `alreadyExists`, …). */
export class GoogleError extends ProviderError {
	constructor(
		message: string,
		status: number,
		readonly reason: string | null
	) {
		super(message, status, reason);
	}
}

/** Google didn't say whether it did what was asked. */
export const unanswered = (error: unknown) =>
	!(error instanceof GoogleError) || error.status >= 500;

export interface Operation {
	name: string;
	status: 'PENDING' | 'RUNNING' | 'DONE';
	zone?: string;
	error?: { errors: { code: string; message: string }[] };
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/** Access tokens by service account, shared by every client for that key. */
const tokens = new Map<string, { token: string; expiresAt: number }>();

export class GcpClient {
	readonly #fetch: typeof fetch;

	constructor(
		private key: ServiceAccountKey,
		private options: ClientOptions = {}
	) {
		this.#fetch = options.fetch ?? fetch;
	}

	get project() {
		return this.key.project_id;
	}

	async #token(scope = SCOPE) {
		const cacheKey = createHash('sha256')
			.update(`${this.key.client_email}\n${this.key.private_key}\n${scope}`)
			.digest('hex');
		const cached = tokens.get(cacheKey);
		if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

		const audience = this.key.token_uri ?? TOKEN_URI;
		if (audience !== TOKEN_URI) {
			throw new AdapterError(`Unsupported Google OAuth token endpoint: ${audience}`);
		}
		const now = Math.floor(Date.now() / 1000);
		const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
		const claims = base64url(
			JSON.stringify({
				iss: this.key.client_email,
				scope,
				aud: audience,
				iat: now,
				exp: now + 3600
			})
		);
		let signature: string;
		try {
			signature = createSign('RSA-SHA256')
				.update(`${header}.${claims}`)
				.sign(this.key.private_key, 'base64url');
		} catch {
			throw new AdapterError('The service account key’s private key couldn’t be read');
		}
		const response = await this.#send(audience, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
				assertion: `${header}.${claims}.${signature}`
			})
		});
		const body = (await response.json().catch(() => null)) as {
			access_token?: string;
			expires_in?: number;
			error_description?: string;
			error?: string;
		} | null;
		if (!response.ok || !body?.access_token) {
			throw new AdapterError(
				`Google refused the service account key: ${body?.error_description ?? body?.error ?? `HTTP ${response.status}`}. It may have been deleted or disabled.`
			);
		}
		tokens.set(cacheKey, {
			token: body.access_token,
			expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000
		});
		return body.access_token;
	}

	async #send(url: string, init: RequestInit) {
		try {
			return await this.#fetch(url, {
				...init,
				redirect: 'error',
				signal: AbortSignal.timeout(60_000)
			});
		} catch (error) {
			throw new AdapterError(
				`Couldn’t reach Google Cloud: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}

	/** A Compute API call; `path` is relative to `projects/<project>/`, or a full URL. */
	async call<T>(method: string, path: string, body?: unknown): Promise<T> {
		const raw = path.startsWith('https://')
			? path
			: `${COMPUTE}projects/${encodeURIComponent(this.project)}/${path}`;
		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			throw new AdapterError('Only the Compute Engine API is used');
		}
		if (parsed.origin !== COMPUTE_ORIGIN || !parsed.pathname.startsWith('/compute/v1/')) {
			throw new AdapterError('Only the Compute Engine API is used');
		}
		return this.#request<T>(method, parsed.href, body, (status, message) =>
			explain(status, message, this.project)
		);
	}

	/**
	 * A call to Cloud Storage, IAM or Cloud Monitoring, for buckets; `url` is
	 * a full URL under one of them.
	 */
	storageCall<T>(method: string, url: string, body?: unknown): Promise<T> {
		const parsed = new URL(url);
		if (
			!STORAGE_APIS.some(
				(api) => parsed.origin === api.origin && parsed.pathname.startsWith(api.pathname)
			)
		) {
			throw new AdapterError(
				'Only the Cloud Storage, IAM and Monitoring APIs are used for buckets'
			);
		}
		return this.#request<T>(
			method,
			parsed.href,
			body,
			(status, message) => explainStorage(status, message, this.project),
			STORAGE_SCOPE
		);
	}

	/** A Cloud Billing catalog read; `path` is relative to `v1/`. */
	catalog<T>(path: string): Promise<T> {
		const parsed = new URL(`${BILLING}${path}`);
		if (parsed.origin !== BILLING_ORIGIN || !parsed.pathname.startsWith('/v1/')) {
			throw new AdapterError('Only the Cloud Billing API is used');
		}
		return this.#request<T>('GET', parsed.href, undefined, (status, message) =>
			/has not been used in project|is disabled/.test(message)
				? `The Cloud Billing API is off in project ${this.project}, so prices are unknown. Turn it on under APIs & Services → Library.`
				: `Google Cloud Billing: ${message}`
		);
	}

	async #request<T>(
		method: string,
		url: string,
		body: unknown,
		describe: (status: number, message: string) => string,
		scope = SCOPE
	): Promise<T> {
		const response = await this.#send(url, {
			method,
			headers: {
				authorization: `Bearer ${await this.#token(scope)}`,
				...(body === undefined ? {} : { 'content-type': 'application/json' })
			},
			body: body === undefined ? undefined : JSON.stringify(body)
		});
		const parsed = (await response.json().catch(() => null)) as
			| (T & { error?: { message?: string; errors?: { reason?: string }[]; status?: string } })
			| null;
		if (!response.ok) {
			const error = parsed?.error;
			const reason = error?.errors?.[0]?.reason ?? error?.status ?? null;
			throw new GoogleError(
				describe(response.status, error?.message ?? `HTTP ${response.status}`),
				response.status,
				reason
			);
		}
		return parsed as T;
	}

	get<T>(path: string) {
		return this.call<T>('GET', path);
	}

	/** Waits for a zonal or global operation, and fails with its first error. */
	async wait(operation: Operation) {
		const path = operation.zone
			? `zones/${encodeURIComponent(operation.zone.split('/').pop()!)}/operations/${encodeURIComponent(operation.name)}`
			: `global/operations/${encodeURIComponent(operation.name)}`;
		const op =
			operation.status === 'DONE'
				? operation
				: await pollUntil<Operation>(
						async () => {
							const next = await this.get<Operation>(path);
							return next.status === 'DONE' ? next : null;
						},
						{
							pollMs: this.options.pollMs ?? 2_000,
							timeoutMs: this.options.operationTimeoutMs ?? 10 * 60_000,
							timeoutMessage: 'A Google Cloud operation took too long',
							isTransient: unanswered
						}
					);
		const first = op.error?.errors[0];
		if (first) throw new GoogleError(first.message, 400, first.code);
	}
}

/** Google's messages, with what to do about the usual ones. */
function explain(status: number, message: string, project: string) {
	if (/has not been used in project|is disabled/.test(message)) {
		return `The Compute Engine API is off in project ${project}. Turn it on under APIs & Services → Library, wait a minute, then try again.`;
	}
	if (/billing/i.test(message)) {
		return `Project ${project} needs a billing account before it can create machines.`;
	}
	if (status === 403) {
		return `Google Cloud refused: ${message}. Give the service account the Compute Instance Admin (v1) role on project ${project}.`;
	}
	return `Google Cloud: ${message}`;
}

/** Cloud Storage's and IAM's messages, with what to do about the usual ones. */
function explainStorage(status: number, message: string, project: string) {
	if (/has not been used in project|is disabled/.test(message)) {
		return `An API buckets need is off in project ${project}: ${message} Turn it on under APIs & Services → Library.`;
	}
	if (status === 403) {
		return `Google Cloud refused: ${message}. Give the service account the bucket roles in docs/adapters/gcp.md.`;
	}
	return `Google Cloud: ${message}`;
}
