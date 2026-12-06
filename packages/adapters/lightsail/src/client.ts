import { signV4, type AccessKey } from '@tramline/adapter-aws/sigv4';
import { AdapterError, ProviderError } from '@tramline/adapter-sdk';

/**
 * A small client for the Lightsail API (JSON 1.1, `Lightsail_20161128.<Action>`),
 * signed with the AWS adapter's SigV4 code, so nothing beyond Node is needed.
 */

export type { AccessKey };

export const TARGET = 'Lightsail_20161128';
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

export function endpoint(region: string) {
	if (!AWS_REGION.test(region)) throw new AdapterError(`Invalid AWS region: ${region}`);
	return `https://lightsail.${region}.amazonaws.com/`;
}

export interface ClientOptions {
	fetch?: typeof fetch;
	/** The time to sign with; tests fix it. */
	now?: () => Date;
	/** How often to check a new instance, and how long to wait for it to run; tests make them short. */
	pollMs?: number;
	readyTimeoutMs?: number;
}

/** A Lightsail error, with the code AWS gives (`NotFoundException`, `AccessDeniedException`, …). */
export class LightsailError extends ProviderError {}

export class LightsailClient {
	readonly #fetch: typeof fetch;

	constructor(
		private key: AccessKey,
		private options: ClientOptions = {}
	) {
		this.#fetch = options.fetch ?? fetch;
	}

	/** One Lightsail action in a region; returns the parsed response. */
	async call<T = Record<string, unknown>>(
		region: string,
		action: string,
		payload: Record<string, unknown> = {}
	): Promise<T> {
		const url = new URL(endpoint(region));
		const body = JSON.stringify(payload);
		let response: Response;
		try {
			response = await this.#fetch(url, {
				method: 'POST',
				headers: signV4({
					key: this.key,
					region,
					service: 'lightsail',
					url,
					body,
					headers: {
						'content-type': 'application/x-amz-json-1.1',
						'x-amz-target': `${TARGET}.${action}`
					},
					now: this.options.now?.() ?? new Date()
				}),
				body,
				redirect: 'error',
				signal: AbortSignal.timeout(60_000)
			});
		} catch (error) {
			throw new AdapterError(
				`Couldn’t reach AWS Lightsail: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		const raw = await response.text();
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			parsed = undefined;
		}
		if (!response.ok) {
			const fields = (parsed ?? {}) as { __type?: unknown; message?: unknown; Message?: unknown };
			// `__type` is a bare code or `namespace#Code`
			const code =
				typeof fields.__type === 'string' ? (fields.__type.split('#').pop() ?? null) : null;
			const message = fields.message ?? fields.Message;
			throw new LightsailError(
				explain(code, typeof message === 'string' ? message : `HTTP ${response.status}`, region),
				response.status,
				code
			);
		}
		if (parsed === null || typeof parsed !== 'object') {
			throw new AdapterError(`AWS Lightsail sent a response that isn’t JSON for ${action}`);
		}
		return parsed as T;
	}

	/** Every page of an action that pages with `pageToken`, as one list of `field`. */
	async all<T>(
		region: string,
		action: string,
		field: string,
		payload: Record<string, unknown> = {}
	): Promise<T[]> {
		const found: T[] = [];
		let token: string | undefined;
		let pages = 0;
		do {
			if (++pages > 200) throw new AdapterError(`Lightsail ${action} exceeded 200 pages`);
			const page = await this.call<Record<string, unknown>>(region, action, {
				...payload,
				...(token ? { pageToken: token } : {})
			});
			const list = page[field];
			if (Array.isArray(list)) found.push(...(list as T[]));
			token = typeof page.nextPageToken === 'string' ? page.nextPageToken : undefined;
		} while (token);
		return found;
	}
}

/** Lightsail's messages, with what to do about the usual ones. */
function explain(code: string | null, message: string, region: string) {
	switch (code) {
		case 'UnrecognizedClientException':
		case 'InvalidClientTokenId':
			return 'AWS doesn’t recognise that access key. Check the access key ID, and that the key is active.';
		case 'InvalidSignatureException':
		case 'SignatureDoesNotMatch':
		case 'IncompleteSignature':
			return 'AWS refused the secret access key. Check you copied all of it.';
		case 'AccessDeniedException':
		case 'NotAuthorized':
			return `AWS refused: ${message} Attach the policy in docs/adapters/lightsail.md to the key’s user.`;
		case 'OptInRequired':
			return `The account can’t use Lightsail in ${region} yet: ${message} Enable the region under Account → AWS Regions, or finish signing up.`;
		case 'AccountSetupInProgressException':
			return 'AWS is still setting up this account; Lightsail works once that finishes (usually within minutes).';
		case 'RegionSetupInProgressException':
			return `AWS is still setting up ${region} for this account. Wait a few minutes and try again.`;
		default:
			return `Lightsail: ${message}`;
	}
}
