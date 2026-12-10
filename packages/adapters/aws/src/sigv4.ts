import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4, headers form. Every header given is signed, along
 * with host and the date, and so is the URL's query string (S3's `?versions`,
 * `?list-type=2&…`). Exported as `@tramline/adapter-aws/sigv4` so other AWS
 * adapters sign the same way.
 */

export interface AccessKey {
	accessKeyId: string;
	secretAccessKey: string;
}

export interface SignInput {
	key: AccessKey;
	region: string;
	service: string;
	url: URL;
	body: string;
	/** Headers to sign and send, with lowercase names. */
	headers?: Record<string, string>;
	/** POST unless given. */
	method?: string;
	now: Date;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) =>
	createHmac('sha256', key).update(value).digest();

/** RFC 3986 encoding, as SigV4 wants it. */
const encode = (value: string) =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);

/** The query string, its parameters encoded and sorted, as SigV4 signs it. */
export function canonicalQuery(url: URL) {
	return [...url.searchParams]
		.map(([name, value]) => `${encode(name)}=${encode(value)}`)
		.sort()
		.join('&');
}

/** `20150830T123600Z`, the form SigV4 dates take. */
export const amzDate = (now: Date) =>
	now
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d{3}/, '');

/** The headers to send: the ones given, `host`, `x-amz-date` and `authorization`. */
export function signV4(input: SignInput): Record<string, string> {
	const { key, region, service, url, body } = input;
	const stamp = amzDate(input.now);
	const day = stamp.slice(0, 8);
	const headers: Record<string, string> = {
		...input.headers,
		host: url.host,
		'x-amz-date': stamp
	};
	const signed = Object.keys(headers).sort();
	const canonical = [
		input.method ?? 'POST',
		url.pathname,
		canonicalQuery(url),
		...signed.map((name) => `${name}:${headers[name]}`),
		'',
		signed.join(';'),
		sha256(body)
	].join('\n');
	const scope = `${day}/${region}/${service}/aws4_request`;
	const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n');
	const signingKey = hmac(
		hmac(hmac(hmac(`AWS4${key.secretAccessKey}`, day), region), service),
		'aws4_request'
	);
	const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
	return {
		...headers,
		authorization: `AWS4-HMAC-SHA256 Credential=${key.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`
	};
}
