import { AdapterError, ProviderError } from '@tramline/adapter-sdk';
import { createHash } from 'node:crypto';
import { signV4, type AccessKey } from './sigv4';
import { parseXml, text, type XmlNode } from './xml';

/**
 * One S3 request to a bucket, signed with SigV4: enough of the S3 API for
 * making, emptying, counting and deleting buckets on any S3-compatible
 * provider (AWS, DigitalOcean Spaces, Linode). Exported as
 * `@tramline/adapter-aws/s3`.
 */

/** An S3 error, with S3's code (`NoSuchBucket`, `BucketAlreadyOwnedByYou`, …). */
export class S3Error extends ProviderError {}

export interface S3Request {
	key: AccessKey;
	/** The bucket's own host, e.g. `tl-x.s3.eu-west-1.amazonaws.com` or `tl-x.nyc3.digitaloceanspaces.com`. */
	host: string;
	/** The region SigV4 signs for. */
	region: string;
	method: string;
	/** e.g. `?versions&max-keys=1000`, or empty. */
	query?: string;
	body?: string;
	headers?: Record<string, string>;
	fetch?: typeof fetch;
	now?: Date;
	/** Who to name in errors, e.g. `S3` or `Spaces`. */
	service?: string;
}

/** The response's root element, or null for an empty body; throws `S3Error` with S3's code. */
export async function s3Request(input: S3Request): Promise<XmlNode | null> {
	const { host, method, body = '', service = 'S3' } = input;
	if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(host))
		throw new AdapterError(`Invalid S3 host: ${host}`);
	const url = new URL(`https://${host}/${input.query ?? ''}`);
	const headers = signV4({
		key: input.key,
		region: input.region,
		service: 's3',
		url,
		body,
		method,
		headers: {
			...input.headers,
			...(body ? { 'content-md5': createHash('md5').update(body).digest('base64') } : {}),
			'x-amz-content-sha256': createHash('sha256').update(body).digest('hex')
		},
		now: input.now ?? new Date()
	});
	let response: Response;
	try {
		response = await (input.fetch ?? fetch)(url, {
			method,
			headers,
			body: body || undefined,
			redirect: 'error',
			signal: AbortSignal.timeout(60_000)
		});
	} catch (error) {
		throw new AdapterError(
			`Couldn’t reach ${service}: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	const raw = await response.text();
	let root: XmlNode | null;
	try {
		root = raw.trim() ? (parseXml(raw).children[0] ?? null) : null;
	} catch {
		root = null;
	}
	if (!response.ok) {
		const code = root?.name === 'Error' ? text(root, 'Code') : null;
		const message = (root?.name === 'Error' && text(root, 'Message')) || `HTTP ${response.status}`;
		throw new S3Error(`${service}: ${message}`, response.status, code);
	}
	return root;
}

export { at, parseXml, text, type XmlNode } from './xml';

/** One S3 request to a bucket whose host and key are already chosen. */
export type S3Send = (method: string, query?: string, body?: string) => Promise<XmlNode | null>;

const NS = 'http://s3.amazonaws.com/doc/2006-03-01/';

export const xmlEscape = (value: string) =>
	value.replace(
		/[<>&'"]/g,
		(c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!
	);

/** A child element's exact text, untrimmed: S3 object keys can start or end with spaces. */
const raw = (node: XmlNode, name: string) => node.children.find((c) => c.name === name)?.text;

/** An S3 error's code, from any S3-speaking adapter. */
export const s3Code = (error: unknown) => (error instanceof ProviderError ? error.code : null);

/**
 * Deletes every object, version and delete marker in a bucket, 1,000 at a
 * time; a bucket that's already gone is empty. Gives up after `rounds`, so a
 * huge bucket finishes on a later run.
 */
export async function emptyS3Bucket(send: S3Send, bucket: string, service = 'S3', rounds = 1_000) {
	for (let round = 0; round < rounds; round++) {
		let listing: XmlNode | null;
		try {
			listing = await send('GET', '?versions&max-keys=1000');
		} catch (error) {
			if (s3Code(error) === 'NoSuchBucket') return;
			throw error;
		}
		const objects = (listing?.children ?? [])
			.filter((c) => c.name === 'Version' || c.name === 'DeleteMarker')
			.map((c) => ({ key: raw(c, 'Key') ?? '', version: text(c, 'VersionId') }));
		if (!objects.length) return;
		const body = `<Delete xmlns="${NS}"><Quiet>true</Quiet>${objects
			.map(
				(o) =>
					`<Object><Key>${xmlEscape(o.key)}</Key>${o.version ? `<VersionId>${xmlEscape(o.version)}</VersionId>` : ''}</Object>`
			)
			.join('')}</Delete>`;
		const result = await send('POST', '?delete', body);
		const failed = (result?.children ?? []).find((c) => c.name === 'Error');
		if (failed) {
			throw new AdapterError(
				`${service} couldn't delete ${raw(failed, 'Key')} from ${bucket}: ${text(failed, 'Message') ?? text(failed, 'Code')}`
			);
		}
	}
	throw new AdapterError(`${bucket} still has objects; Tramline will carry on emptying it`);
}

/** Deletes a bucket; one that's already gone is fine. */
export async function deleteS3Bucket(send: S3Send) {
	try {
		await send('DELETE');
	} catch (error) {
		if (s3Code(error) !== 'NoSuchBucket') throw error;
	}
}

/**
 * Counts a bucket's objects and bytes by listing it (ListObjectsV2), for up
 * to `pages` pages of 1,000; `complete` is false when it stopped short.
 */
export async function listS3Usage(send: S3Send, pages: number) {
	let objects = 0;
	let bytes = 0;
	let token: string | null = null;
	for (let page = 0; page < pages; page++) {
		const query: string =
			'?list-type=2&max-keys=1000' +
			(token ? `&continuation-token=${encodeURIComponent(token)}` : '');
		const listing = await send('GET', query);
		for (const item of (listing?.children ?? []).filter((c) => c.name === 'Contents')) {
			objects++;
			bytes += Number(text(item, 'Size') ?? 0);
		}
		token = text(listing ?? undefined, 'NextContinuationToken');
		if (text(listing ?? undefined, 'IsTruncated') !== 'true' || !token) {
			return { objects, bytes, complete: true };
		}
	}
	return { objects, bytes, complete: false };
}
