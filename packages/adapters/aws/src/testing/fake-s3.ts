import { createHash, createHmac } from 'node:crypto';
import { expect } from 'vitest';

/**
 * A fake S3-compatible bucket API for other adapters' tests (Spaces,
 * Linode): it checks every request's SigV4 signature, worked out here on its
 * own, and keeps buckets with their ACL header and objects' versions.
 * Exported as `@tramline/adapter-aws/testing/fake-s3`; tests only.
 */

export interface FakeBucket {
	region: string;
	/** The access key that made it. */
	owner: string;
	acl: string | null;
	/** key → versions' sizes */
	objects: Map<string, number[]>;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) =>
	createHmac('sha256', key).update(value).digest();
const encode = (value: string) =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);
const unescape = (value: string) =>
	value
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&apos;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, '&');
const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;');

const xml = (body: string, status = 200) =>
	new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
		status,
		headers: { 'content-type': 'application/xml' }
	});
export const s3Error = (status: number, code: string, message = code) =>
	xml(`<Error><Code>${code}</Code><Message>${message}</Message></Error>`, status);

/** The access key a request was signed with, or null if the signature is wrong. */
export function verifySigV4(
	url: URL,
	init: RequestInit,
	region: string,
	secrets: Map<string, string>
) {
	const headers = new Headers(init.headers);
	const auth = headers.get('authorization') ?? '';
	const [, keyId, day, signedRegion, service] =
		auth.match(/Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request/) ?? [];
	expect(signedRegion).toBe(region);
	expect(service).toBe('s3');
	const secret = secrets.get(keyId!);
	if (!secret) return null;
	const signed = auth.match(/SignedHeaders=([^,]+)/)![1]!.split(';');
	expect(signed).toContain('host');
	const body = String(init.body ?? '');
	expect(headers.get('x-amz-content-sha256')).toBe(sha256(body));
	const query = [...url.searchParams]
		.map(([k, v]) => `${encode(k)}=${encode(v)}`)
		.sort()
		.join('&');
	const canonical = [
		init.method ?? 'GET',
		url.pathname,
		query,
		...signed.map((name) => `${name}:${name === 'host' ? url.host : headers.get(name)}`),
		'',
		signed.join(';'),
		sha256(body)
	].join('\n');
	const scope = `${day}/${region}/s3/aws4_request`;
	const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day!), region), 's3'), 'aws4_request');
	const expected = createHmac('sha256', key)
		.update(['AWS4-HMAC-SHA256', headers.get('x-amz-date')!, scope, sha256(canonical)].join('\n'))
		.digest('hex');
	return auth.split('Signature=')[1] === expected ? keyId! : null;
}

export interface FakeS3Options {
	/** Every bucket, by name; a test can add objects or someone else's buckets. */
	buckets: Map<string, FakeBucket>;
	/** Access key → secret; every request must be signed by one. */
	secrets: Map<string, string>;
	/** May this key reach this bucket? Defaults to its owner only. */
	allowed?: (key: string, bucket: string, bucketInfo: FakeBucket | undefined) => boolean;
	/** The code S3 answers for a name someone else has. */
	takenCode?: string;
	/** The bucket and region a request is for; defaults to `<bucket>.<region>.<domain>`. */
	locate?: (url: URL) => { name: string; region: string };
}

/** Handles a request to `https://<bucket>.<region>.<domain>/…`. */
export function fakeS3Request(
	url: URL,
	init: RequestInit,
	{ buckets, secrets, allowed, takenCode = 'BucketAlreadyExists', locate }: FakeS3Options
) {
	const [name, region] = locate
		? (({ name, region }) => [name, region])(locate(url))
		: url.hostname.split('.');
	const method = init.method ?? 'GET';
	const body = String(init.body ?? '');
	const key = verifySigV4(url, init, region!, secrets);
	if (!key) return s3Error(403, 'SignatureDoesNotMatch');
	if (body) {
		expect(new Headers(init.headers).get('content-md5')).toBe(
			createHash('md5').update(body).digest('base64')
		);
	}
	const found = buckets.get(name!);
	const may = allowed ?? ((k, _b, info) => !info || info.owner === k);
	const sub = [...url.searchParams.keys()][0] ?? '';
	if (method === 'PUT' && !sub) {
		if (found) {
			return found.owner === key
				? s3Error(409, 'BucketAlreadyOwnedByYou')
				: s3Error(409, takenCode);
		}
		buckets.set(name!, {
			region: region!,
			owner: key,
			acl: new Headers(init.headers).get('x-amz-acl'),
			objects: new Map()
		});
		return new Response(null);
	}
	if (!found) return s3Error(404, 'NoSuchBucket');
	if (!may(key, name!, found)) return s3Error(403, 'AccessDenied');
	if (found.region !== region) return s3Error(301, 'PermanentRedirect');
	if (method === 'PUT' && sub === 'acl') {
		found.acl = new Headers(init.headers).get('x-amz-acl');
		return new Response(null);
	}
	if (method === 'GET' && sub === 'acl') {
		return xml(
			'<AccessControlPolicy><AccessControlList></AccessControlList></AccessControlPolicy>'
		);
	}
	if (method === 'DELETE' && !sub) {
		if (found.objects.size) return s3Error(409, 'BucketNotEmpty');
		buckets.delete(name!);
		return new Response(null, { status: 204 });
	}
	if (method === 'GET' && sub === 'versions') {
		const versions = [...found.objects]
			.slice(0, 1000)
			.flatMap(([k, sizes]) =>
				sizes.map(
					(size, i) =>
						`<Version><Key>${escape(k)}</Key><VersionId>v${i}</VersionId><Size>${size}</Size></Version>`
				)
			);
		return xml(`<ListVersionsResult>${versions.join('')}</ListVersionsResult>`);
	}
	if (method === 'POST' && sub === 'delete') {
		for (const [, k] of body.matchAll(/<Key>([^<]*)<\/Key>/g)) found.objects.delete(unescape(k!));
		return xml('<DeleteResult></DeleteResult>');
	}
	if (method === 'GET' && url.searchParams.get('list-type') === '2') {
		const all = [...found.objects].sort(([a], [b]) => a.localeCompare(b));
		const from = Number(url.searchParams.get('continuation-token') ?? 0);
		const page = all.slice(from, from + 1000);
		const more = from + 1000 < all.length;
		return xml(
			`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 1000}</NextContinuationToken>` : ''}${page.map(([k, sizes]) => `<Contents><Key>${escape(k)}</Key><Size>${sizes.at(-1)}</Size></Contents>`).join('')}</ListBucketResult>`
		);
	}
	throw new Error(`unexpected S3 ${method} ${url.href}`);
}
