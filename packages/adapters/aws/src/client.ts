import { AdapterError, ProviderError } from '@tramline/adapter-sdk';
import { s3Request, S3Error } from './s3';
import { signV4, type AccessKey } from './sigv4';
import { at, items, parseXml, text, type XmlNode } from './xml';

/**
 * A small client for the EC2 Query API, signed with AWS Signature Version 4
 * from an access key, so nothing beyond Node is needed.
 */

export type { AccessKey };

export const EC2_VERSION = '2016-11-15';
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
export function endpoint(region: string) {
	if (!AWS_REGION.test(region)) {
		throw new AdapterError(`Invalid AWS region: ${region}`);
	}
	return `https://ec2.${region}.amazonaws.com/`;
}

export interface ClientOptions {
	fetch?: typeof fetch;
	/** The time to sign with; tests fix it. */
	now?: () => Date;
}

/** An EC2 error, with the code AWS gives (`AuthFailure`, `InvalidInstanceID.NotFound`, …). */
export class AwsError extends ProviderError {}

/** RFC 3986 encoding, as SigV4 wants it. */
const encode = (value: string) =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);

/** EC2's numbered list parameters: `Filter.1.Name`, `Filter.1.Value.1`, … */
export function filters(values: Record<string, string[]>) {
	const params: Record<string, string> = {};
	Object.entries(values).forEach(([name, list], i) => {
		params[`Filter.${i + 1}.Name`] = name;
		list.forEach((value, j) => (params[`Filter.${i + 1}.Value.${j + 1}`] = value));
	});
	return params;
}

/** Tags to give what's made: `TagSpecification.1.Tag.1.Key`, … */
export function tags(prefix: string, values: Record<string, string>) {
	const params: Record<string, string> = {};
	Object.entries(values).forEach(([key, value], i) => {
		params[`${prefix}.Tag.${i + 1}.Key`] = key;
		params[`${prefix}.Tag.${i + 1}.Value`] = value;
	});
	return params;
}

export class AwsClient {
	readonly #fetch: typeof fetch;

	constructor(
		private key: AccessKey,
		private options: ClientOptions = {}
	) {
		this.#fetch = options.fetch ?? fetch;
	}

	/**
	 * Signs a request for `service` in `region` (SigV4, headers form). Every
	 * header given is signed, along with host and the date.
	 */
	sign(
		region: string,
		service: string,
		url: URL,
		body: string,
		extra: Record<string, string> = {
			'content-type': 'application/x-www-form-urlencoded; charset=utf-8'
		}
	) {
		return signV4({
			key: this.key,
			region,
			service,
			url,
			body,
			headers: extra,
			now: this.options.now?.() ?? new Date()
		});
	}

	/** One EC2 action in a region; returns the response's root element. */
	call(region: string, action: string, params: Record<string, string> = {}) {
		return this.query(endpoint(region), region, 'ec2', EC2_VERSION, action, params);
	}

	/**
	 * One action of an AWS Query API (EC2, IAM, STS, CloudWatch), signed for
	 * `service` in `region`; returns the response's root element.
	 */
	async query(
		url: string,
		region: string,
		service: string,
		version: string,
		action: string,
		params: Record<string, string> = {}
	) {
		const address = new URL(url);
		if (address.protocol !== 'https:' || !address.hostname.endsWith('.amazonaws.com')) {
			throw new AdapterError(`Invalid AWS endpoint: ${address.href}`);
		}
		const body = Object.entries({ Action: action, Version: version, ...params })
			.map(([name, value]) => `${encode(name)}=${encode(value)}`)
			.join('&');
		let response: Response;
		try {
			response = await this.#fetch(address, {
				method: 'POST',
				headers: this.sign(region, service, address, body),
				body,
				redirect: 'error',
				signal: AbortSignal.timeout(60_000)
			});
		} catch (error) {
			throw new AdapterError(
				`Couldn’t reach AWS: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		const raw = await response.text();
		let root: XmlNode | undefined;
		try {
			root = parseXml(raw).children[0];
		} catch {
			root = undefined;
		}
		if (!response.ok) {
			// EC2: <Response><Errors><Error>; IAM, STS and CloudWatch: <ErrorResponse><Error>
			const error = at(root, 'Errors', 'Error') ?? at(root, 'Error');
			const code = text(error, 'Code');
			throw new AwsError(
				explain(code, text(error, 'Message') ?? `HTTP ${response.status}`, region),
				response.status,
				code
			);
		}
		if (!root) throw new AdapterError(`AWS sent a response that isn’t XML for ${action}`);
		return root;
	}

	/**
	 * One S3 request to a bucket (virtual-hosted style), e.g.
	 * `s3('PUT', bucket, region, '?encryption', xml)`. Returns the response's
	 * root element, or null for an empty body; throws `AwsError` with S3's code.
	 */
	async s3(
		method: string,
		bucket: string,
		region: string,
		query = '',
		body = '',
		headers: Record<string, string> = {}
	) {
		if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
			throw new AdapterError(`Invalid bucket name: ${bucket}`);
		}
		if (!AWS_REGION.test(region)) throw new AdapterError(`Invalid AWS region: ${region}`);
		try {
			return await s3Request({
				key: this.key,
				host: `${bucket}.s3.${region}.amazonaws.com`,
				region,
				method,
				query,
				body,
				headers,
				fetch: this.#fetch,
				now: this.options.now?.() ?? new Date()
			});
		} catch (error) {
			if (!(error instanceof S3Error)) throw error;
			throw new AwsError(
				explain(error.code, error.message.replace(/^S3: /, ''), region),
				error.status,
				error.code
			);
		}
	}

	/**
	 * One call to an AWS JSON 1.1 API, such as the Price List Query API
	 * (`AWSPriceListService.GetProducts`); returns the parsed response.
	 */
	async json(
		url: string,
		region: string,
		service: string,
		target: string,
		payload: unknown,
		timeoutMs = 60_000
	): Promise<unknown> {
		const address = new URL(url);
		if (address.protocol !== 'https:' || !address.hostname.endsWith('.amazonaws.com')) {
			throw new AdapterError(`Invalid AWS API URL: ${address.href}`);
		}
		const body = JSON.stringify(payload);
		let response: Response;
		try {
			response = await this.#fetch(address, {
				method: 'POST',
				headers: this.sign(region, service, address, body, {
					'content-type': 'application/x-amz-json-1.1',
					'x-amz-target': target
				}),
				body,
				redirect: 'error',
				signal: AbortSignal.timeout(timeoutMs)
			});
		} catch (error) {
			throw new AdapterError(
				`Couldn’t reach AWS: ${error instanceof Error ? error.message : String(error)}`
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
			throw new AwsError(
				`AWS: ${typeof message === 'string' ? message : `HTTP ${response.status}`}`,
				response.status,
				code
			);
		}
		if (parsed === undefined) {
			throw new AdapterError(`AWS sent a response that isn’t JSON for ${target}`);
		}
		return parsed;
	}

	/** Every page of an action that pages with NextToken, as one list of a set's items. */
	async all(region: string, action: string, set: string, params: Record<string, string> = {}) {
		const found: XmlNode[] = [];
		let token: string | null = null;
		let pages = 0;
		do {
			if (++pages > 200) throw new AdapterError(`AWS ${action} exceeded 200 pages`);
			const page = await this.call(region, action, {
				...params,
				...(token ? { NextToken: token } : {})
			});
			found.push(...items(page, set));
			token = text(page, 'nextToken');
		} while (token);
		return found;
	}
}

/** EC2's messages, with what to do about the usual ones. */
function explain(code: string | null, message: string, region: string) {
	switch (code) {
		case 'AuthFailure':
		case 'InvalidClientTokenId':
			return 'AWS doesn’t recognise that access key. Check the access key ID, and that the key is active.';
		case 'SignatureDoesNotMatch':
			return 'AWS refused the secret access key. Check you copied all of it.';
		case 'UnauthorizedOperation':
			return `AWS refused: ${message.split(' Encoded authorization failure message')[0]} Attach the policy in docs/adapters/aws.md to the key’s user.`;
		case 'AccessDenied':
			return `AWS refused: ${message} Check the key’s policy against docs/adapters/aws.md.`;
		case 'OptInRequired':
			return `The account can’t use ${region} yet: ${message} Enable the region under Account → AWS Regions, or finish signing up.`;
		case 'PendingVerification':
			return 'AWS is still verifying this account; it can create instances once that finishes (usually within minutes, sometimes hours).';
		case 'VcpuLimitExceeded':
			return `The account’s vCPU quota in ${region} doesn’t allow this: ${message} Request more under Service Quotas → EC2, or pick a smaller size.`;
		case 'RulesPerSecurityGroupLimitExceeded':
			return `The account’s quota of rules per security group in ${region} doesn’t allow this: ${message} Allow fewer addresses on the service’s public ports, or request more under Service Quotas → Amazon VPC.`;
		case 'SecurityGroupsPerInterfaceLimitExceeded':
		case 'SecurityGroupsPerInstanceLimitExceeded':
			return `The instance has as many security groups as ${region} allows: ${message} Take one off it, or request more under Service Quotas → Amazon VPC.`;
		case 'SecurityGroupLimitExceeded':
			return `The account’s quota of security groups in ${region} doesn’t allow this: ${message} Delete some, or request more under Service Quotas → Amazon VPC.`;
		case 'MaxSpotInstanceCountExceeded':
			return `The account’s spot vCPU quota in ${region} doesn’t allow this: ${message} It’s separate from the on-demand one; request more under Service Quotas → EC2 (“All Standard … Spot Instance Requests”), or use on-demand.`;
		default:
			return `AWS: ${message}`;
	}
}
