import { AdapterError, pollUntil, ProviderError } from '@tramline/adapter-sdk';
import { createHash } from 'node:crypto';

/**
 * A small client for Azure Resource Manager, signed in as a service
 * principal (an app registration's client secret) with the OAuth client
 * credentials flow, so nothing beyond Node is needed.
 */

export interface ServicePrincipal {
	tenantId: string;
	clientId: string;
	clientSecret: string;
	subscriptionId: string;
}

export const ARM = 'https://management.azure.com/';
const ARM_ORIGIN = new URL(ARM).origin;
export const LOGIN = 'https://login.microsoftonline.com/';
const LOGIN_ORIGIN = new URL(LOGIN).origin;
const SCOPE = 'https://management.azure.com/.default';

export interface ClientOptions {
	fetch?: typeof fetch;
	/** How often to check a running operation; tests make it fast. */
	pollMs?: number;
	operationTimeoutMs?: number;
}

/** An Azure error, with the code Azure gives (`ResourceNotFound`, `AuthorizationFailed`, …). */
export class AzureError extends ProviderError {}

/** Access tokens by service principal, shared by every client for it. */
const tokens = new Map<string, { token: string; expiresAt: number }>();

export class AzureClient {
	readonly #fetch: typeof fetch;

	constructor(
		private principal: ServicePrincipal,
		private options: ClientOptions = {}
	) {
		this.#fetch = options.fetch ?? fetch;
	}

	get subscription() {
		return this.principal.subscriptionId;
	}

	async #token() {
		const { tenantId, clientId, clientSecret } = this.principal;
		const cacheKey = createHash('sha256')
			.update(`${tenantId}\n${clientId}\n${clientSecret}`)
			.digest('hex');
		const cached = tokens.get(cacheKey);
		if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

		const tokenUrl = new URL(`${LOGIN}${encodeURIComponent(tenantId)}/oauth2/v2.0/token`);
		if (tokenUrl.origin !== LOGIN_ORIGIN) {
			throw new AdapterError('Invalid Azure tenant ID');
		}
		const response = await this.#send(tokenUrl.href, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'client_credentials',
				client_id: clientId,
				client_secret: clientSecret,
				scope: SCOPE
			})
		});
		const body = (await response.json().catch(() => null)) as {
			access_token?: string;
			expires_in?: number;
			error?: string;
			error_description?: string;
		} | null;
		if (!response.ok || !body?.access_token) {
			throw new AdapterError(signInError(body?.error_description ?? body?.error, response.status));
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
				`Couldn’t reach Azure: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}

	async #request(method: string, path: string, body?: unknown) {
		const raw = path.startsWith('https://')
			? path
			: `${ARM}subscriptions/${encodeURIComponent(this.subscription)}${path.startsWith('?') ? '' : '/'}${path}`;
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(raw);
		} catch {
			throw new AdapterError('Only Azure Resource Manager is used');
		}
		if (parsedUrl.origin !== ARM_ORIGIN) {
			throw new AdapterError('Only Azure Resource Manager is used');
		}
		const response = await this.#send(parsedUrl.href, {
			method,
			headers: {
				authorization: `Bearer ${await this.#token()}`,
				...(body === undefined ? {} : { 'content-type': 'application/json' })
			},
			body: body === undefined ? undefined : JSON.stringify(body)
		});
		const parsed = (await response.json().catch(() => null)) as {
			error?: { code?: string; message?: string };
		} | null;
		if (!response.ok) {
			const code = parsed?.error?.code ?? null;
			throw new AzureError(
				explain(response.status, code, parsed?.error?.message ?? `HTTP ${response.status}`),
				response.status,
				code
			);
		}
		return { response, body: parsed };
	}

	/** A Resource Manager call; `path` is relative to `subscriptions/<id>/`, or a full URL. */
	async call<T>(method: string, path: string, body?: unknown): Promise<T> {
		return (await this.#request(method, path, body)).body as T;
	}

	get<T>(path: string) {
		return this.call<T>('GET', path);
	}

	/** A PUT, DELETE or action (POST) that Azure may finish later: waits for it, and fails with its error. */
	async run<T>(method: 'PUT' | 'DELETE' | 'POST', path: string, body?: unknown): Promise<T> {
		const { response, body: result } = await this.#request(method, path, body);
		const async = response.headers.get('azure-asyncoperation');
		const location = response.headers.get('location');
		if (async) await this.#poll(async);
		else if (response.status === 202 && location) await this.#poll(location, true);
		return result as T;
	}

	async #poll(url: string, byLocation = false) {
		await pollUntil<true>(
			async () => {
				const { response, body } = await this.#request('GET', url);
				if (byLocation) return response.status !== 202 ? true : null;
				const op = body as { status?: string; error?: { code?: string; message?: string } };
				if (op.status === 'Succeeded') return true;
				if (op.status === 'Failed' || op.status === 'Canceled') {
					const code = op.error?.code ?? null;
					throw new AzureError(
						explain(400, code, op.error?.message ?? `The operation was ${op.status.toLowerCase()}`),
						400,
						code
					);
				}
				return null;
			},
			{
				pollMs: this.options.pollMs ?? 2_000,
				timeoutMs: this.options.operationTimeoutMs ?? 10 * 60_000,
				timeoutMessage: 'An Azure operation took too long',
				isTransient: (error) => error instanceof AzureError && error.status >= 500
			}
		);
	}
}

/** What's at a path, or null when there's nothing. */
export async function find<T>(api: AzureClient, path: string): Promise<T | null> {
	try {
		return await api.get<T>(path);
	} catch (error) {
		if (error instanceof AzureError && error.status === 404) return null;
		throw error;
	}
}

/** Entra ID's sign-in errors, by their AADSTS code. */
function signInError(description: string | undefined, status: number) {
	const text = description ?? `HTTP ${status}`;
	if (/AADSTS7000215/.test(text)) {
		return 'Azure refused the client secret. Check you copied its Value (not its Secret ID), and that it hasn’t expired.';
	}
	if (/AADSTS700016/.test(text)) {
		return 'Azure has no app with that client ID in this tenant. Check the Application (client) ID and the Directory (tenant) ID.';
	}
	if (/AADSTS90002|AADSTS900023/.test(text)) {
		return 'Azure has no tenant with that ID. Use the Directory (tenant) ID from the app’s overview page.';
	}
	return `Azure refused to sign in: ${text.split('\n')[0]}`;
}

/** Azure's messages, with what to do about the usual ones. */
function explain(status: number, code: string | null, message: string) {
	if (code === 'MissingSubscriptionRegistration') {
		return `The subscription can’t use this service yet: ${message} Register Microsoft.Compute and Microsoft.Network under Subscription → Resource providers, then try again.`;
	}
	if (code === 'SubscriptionNotFound' || code === 'InvalidSubscriptionId') {
		return 'Azure has no subscription with that ID that the app can see. Check the subscription ID, and give the app a role on it.';
	}
	if (code === 'AuthorizationFailed' || code === 'LinkedAuthorizationFailed' || status === 403) {
		return `Azure refused: ${message} Give the app the Contributor role on the subscription, or on the resource group.`;
	}
	if (code === 'SkuNotAvailable') {
		return `That size isn’t available in this region for the subscription right now (${message}). Try another size or region.`;
	}
	if (code && /Quota/i.test(code)) {
		return `The subscription’s quota doesn’t allow this: ${message} Request more under Subscription → Usage + quotas, or pick a smaller size.`;
	}
	return `Azure: ${message}`;
}
