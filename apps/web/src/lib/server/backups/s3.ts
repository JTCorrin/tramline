import { createHash, createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** An S3-compatible bucket: AWS S3, Cloudflare R2, Backblaze B2, MinIO… */
export interface S3Target {
	/** e.g. `https://s3.eu-west-1.amazonaws.com` or `https://<account>.r2.cloudflarestorage.com`. */
	endpoint: string;
	region: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** `endpoint/bucket/key` instead of `bucket.endpoint/key`; MinIO and most self-hosted stores need it. */
	pathStyle: boolean;
}

const S3_TIMEOUT_MS = 15_000;
const MAX_LIST_PAGES = 1_000;

function extractMappedIpv4(ip: string): string | null {
	const lower = ip.toLowerCase();
	if (!lower.startsWith('::ffff:')) return null;
	const rest = lower.slice(7);
	if (isIP(rest) === 4) return rest;
	const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (!hex) return null;
	const hi = parseInt(hex[1]!, 16);
	const lo = parseInt(hex[2]!, 16);
	return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

export function isBlockedS3Ip(
	address: string,
	allowPrivate = false,
	allowLoopback = false
): boolean {
	const clean = address
		.replace(/^\[|\]$/g, '')
		.split('%')[0]!
		.toLowerCase();
	const target = extractMappedIpv4(clean) ?? clean;
	const family = isIP(target);
	if (family === 4) {
		const [a, b, c, d] = target.split('.').map(Number) as [number, number, number, number];
		if (a === 0) return true; // 0.0.0.0/8 unspecified
		if (a === 127 && !allowLoopback) return true; // 127.0.0.0/8 loopback
		if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
		if (a === 168 && b === 63 && c === 129 && d === 16) return true; // Azure WireServer
		if (a === 10 && b === 231) return true; // 10.231.0.0/16 Tramline WireGuard mesh
		if (!allowPrivate) {
			if (a === 10) return true; // 10.0.0.0/8
			if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
			if (a === 192 && b === 168) return true; // 192.168.0.0/16
			if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
		}
		return false;
	}
	if (family === 6) {
		if (target === '::' || /^0(:0)*$/.test(target)) return true; // unspecified
		if (!allowLoopback && (target === '::1' || /^(0:){7}0*1$/.test(target))) return true; // loopback
		if (/^fe[89ab][0-9a-f]:/.test(target)) return true; // fe80::/10 link-local
		if (target === 'fd00:ec2::254') return true; // AWS IPv6 IMDS
		if (!allowPrivate && /^f[cd][0-9a-f]{2}:/.test(target)) return true; // fc00::/7 ULA
		return false;
	}
	return false;
}

/**
 * What an endpoint may point at. `allowLoopback` is for local installs (a
 * MinIO next to Tramline in development and tests); a real install never
 * sends backups to its own machine's services.
 */
export interface S3EndpointRules {
	allowPrivate?: boolean;
	allowLoopback?: boolean;
}

/** Synchronous SSRF validation of an S3 endpoint URL (protocol, credentials, hostname, literal IP). */
export function assertSafeS3Endpoint(endpoint: string, options: S3EndpointRules = {}) {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		throw new Error('Invalid S3 endpoint URL');
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new Error('S3 endpoint must use http:// or https://');
	}
	if (url.username || url.password) {
		throw new Error('S3 endpoint must not contain embedded credentials');
	}
	const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	if (!options.allowLoopback && (host === 'localhost' || host.endsWith('.localhost'))) {
		throw new Error('S3 endpoint cannot point at localhost');
	}
	if (isIP(host) && isBlockedS3Ip(host, options.allowPrivate, options.allowLoopback)) {
		throw new Error(`S3 endpoint cannot point at ${url.hostname}`);
	}
	return url;
}

/** Async SSRF check that also resolves DNS and verifies every returned IP address. */
export async function assertSafeS3Destination(
	endpoint: string,
	options: S3EndpointRules & { resolve?: boolean } = {}
) {
	const url = assertSafeS3Endpoint(endpoint, options);
	const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	if (options.resolve === false || isIP(host)) return url;
	let records: { address: string }[];
	try {
		records = await lookup(host, { all: true });
	} catch {
		throw new Error(`Could not resolve S3 host ${url.hostname}`);
	}
	for (const rec of records) {
		if (isBlockedS3Ip(rec.address, options.allowPrivate, options.allowLoopback)) {
			throw new Error(`S3 host ${url.hostname} resolves to a blocked address`);
		}
	}
	return url;
}

/** RFC 3986 encoding, as SigV4 requires (`encodeURIComponent` leaves `!'()*` alone). */
const encode = (value: string) =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string) =>
	createHmac('sha256', key).update(value).digest();

/** Where an object lives, path-style or virtual-hosted. */
export function objectUrl(target: S3Target, key: string) {
	const base = new URL(target.endpoint);
	const path = key.split('/').map(encode).join('/');
	if (target.pathStyle) {
		base.pathname = `${base.pathname.replace(/\/$/, '')}/${encode(target.bucket)}/${path}`;
	} else {
		base.hostname = `${target.bucket}.${base.hostname}`;
		base.pathname = `${base.pathname.replace(/\/$/, '')}/${path}`;
	}
	return base;
}

/**
 * A presigned URL (AWS Signature Version 4, query-string authentication):
 * whoever holds it can do exactly `method` on exactly `key` until it expires,
 * without ever seeing the credentials. This is how agents upload and download
 * backups.
 */
export function presign(
	target: S3Target,
	method: 'GET' | 'PUT' | 'DELETE' | 'HEAD',
	key: string,
	{
		expiresIn = 3600,
		now = new Date(),
		query: extra = {}
	}: { expiresIn?: number; now?: Date; query?: Record<string, string> } = {}
) {
	const url = objectUrl(target, key);
	const stamp = now
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d{3}/, '');
	const day = stamp.slice(0, 8);
	const scope = `${day}/${target.region}/s3/aws4_request`;

	const params: [string, string][] = [
		['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
		['X-Amz-Credential', `${target.accessKeyId}/${scope}`],
		['X-Amz-Date', stamp],
		['X-Amz-Expires', String(expiresIn)],
		['X-Amz-SignedHeaders', 'host'],
		...Object.entries(extra)
	];
	const query = params
		.map(([k, v]) => [encode(k), encode(v)])
		.sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0))
		.map(([k, v]) => `${k}=${v}`)
		.join('&');

	const canonical = [
		method,
		url.pathname,
		query,
		`host:${url.host}\n`,
		'host',
		'UNSIGNED-PAYLOAD'
	].join('\n');
	const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n');
	let signingKey = hmac(`AWS4${target.secretAccessKey}`, day);
	for (const part of [target.region, 's3', 'aws4_request']) signingKey = hmac(signingKey, part);
	const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');

	return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${signature}`;
}

/**
 * Object keys under a prefix, oldest name first (ListObjectsV2, following
 * continuation tokens).
 */
export async function listObjects(
	target: S3Target,
	prefix: string,
	fetcher: typeof fetch = fetch
): Promise<string[]> {
	const keys: string[] = [];
	let token: string | undefined;
	let pages = 0;
	do {
		if (++pages > MAX_LIST_PAGES) {
			throw new Error(`Listing the bucket exceeded ${MAX_LIST_PAGES} pages`);
		}
		const query: Record<string, string> = { 'list-type': '2', prefix };
		if (token) query['continuation-token'] = token;
		const response = await fetcher(presign(target, 'GET', '', { expiresIn: 60, query }), {
			redirect: 'error',
			signal: AbortSignal.timeout(S3_TIMEOUT_MS)
		});
		const body = await response.text();
		if (!response.ok) {
			const code = s3ErrorCode(body);
			throw new Error(
				`Listing the bucket failed: HTTP ${response.status}${code ? ` ${code}` : ''}`
			);
		}
		for (const match of body.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(unescapeXml(match[1]!));
		const rawToken = /<IsTruncated>true<\/IsTruncated>/.test(body)
			? body.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1]
			: undefined;
		token = rawToken ? unescapeXml(rawToken) : undefined;
	} while (token);
	return keys.sort();
}

/** Extracts the XML `<Code>` from an S3 error response body, if present. */
export const s3ErrorCode = (body: string) => body.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? null;

const unescapeXml = (value: string) =>
	value
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, '&');
