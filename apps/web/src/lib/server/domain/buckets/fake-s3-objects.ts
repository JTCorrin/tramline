import { createHash, createHmac } from 'node:crypto';
import type { S3Message, S3Reply } from './s3-objects';

/**
 * A small S3 for the object browser's tests: one bucket, its objects in a
 * map. It checks each request's SigV4 signature, worked out here on its
 * own, and answers ListObjectsV2 (with a delimiter and pages), GET, PUT and
 * DeleteObjects. Tests only.
 */

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) =>
	createHmac('sha256', key).update(value).digest();
const encode = (value: string) =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);
const escape = (value: string) =>
	value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescape = (value: string) =>
	value
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&apos;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, '&');

const reply = (status: number, body: string | Buffer = '', headers: Record<string, string> = {}) =>
	({ status, headers, body: Buffer.from(body) }) satisfies S3Reply;
const error = (status: number, code: string) =>
	reply(status, `<Error><Code>${code}</Code><Message>${code} here</Message></Error>`);

export function fakeS3Objects(options: {
	bucket: string;
	region: string;
	key: { accessKeyId: string; secretAccessKey: string };
	pathStyle: boolean;
}) {
	const objects = new Map<string, { body: Buffer; type: string }>();
	const requests: S3Message[] = [];

	function verify(message: S3Message) {
		const auth = message.headers.authorization ?? '';
		const [, keyId, day, region] =
			auth.match(/Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request/) ?? [];
		if (keyId !== options.key.accessKeyId || region !== options.region) return false;
		const signed = auth.match(/SignedHeaders=([^,]+)/)![1]!.split(';');
		const hash = sha256(message.body ?? '');
		if (message.headers['x-amz-content-sha256'] !== hash) return false;
		const query = [...message.url.searchParams]
			.map(([k, v]) => `${encode(k)}=${encode(v)}`)
			.sort()
			.join('&');
		const canonical = [
			message.method,
			message.url.pathname,
			query,
			...signed.map((name) => `${name}:${message.headers[name]}`),
			'',
			signed.join(';'),
			hash
		].join('\n');
		const scope = `${day}/${region}/s3/aws4_request`;
		const signingKey = hmac(
			hmac(hmac(hmac(`AWS4${options.key.secretAccessKey}`, day!), region!), 's3'),
			'aws4_request'
		);
		const expected = createHmac('sha256', signingKey)
			.update(
				['AWS4-HMAC-SHA256', message.headers['x-amz-date'], scope, sha256(canonical)].join('\n')
			)
			.digest('hex');
		return auth.endsWith(`Signature=${expected}`);
	}

	async function send(message: S3Message): Promise<S3Reply> {
		requests.push(message);
		if (!verify(message)) return error(403, 'SignatureDoesNotMatch');
		const parts = message.url.pathname.split('/').slice(1);
		let bucket: string;
		if (options.pathStyle) bucket = parts.shift()!;
		else bucket = message.url.host.split('.')[0]!;
		if (bucket !== options.bucket) return error(404, 'NoSuchBucket');
		const key = parts.map(decodeURIComponent).join('/');
		const q = message.url.searchParams;

		if (message.method === 'GET' && !key) {
			const prefix = q.get('prefix') ?? '';
			const delimiter = q.get('delimiter') ?? '';
			const max = Number(q.get('max-keys') ?? 1000);
			const after = q.get('continuation-token') ?? '';
			const entries: { key: string; folder: boolean }[] = [];
			const seen = new Set<string>();
			for (const k of [...objects.keys()].sort()) {
				if (!k.startsWith(prefix)) continue;
				const rest = k.slice(prefix.length);
				const cut = delimiter ? rest.indexOf(delimiter) : -1;
				if (cut >= 0) {
					const folder = prefix + rest.slice(0, cut + 1);
					if (!seen.has(folder)) entries.push({ key: folder, folder: true });
					seen.add(folder);
				} else entries.push({ key: k, folder: false });
			}
			const from = after ? entries.findIndex((e) => e.key > after) : 0;
			const pageEntries = from < 0 ? [] : entries.slice(from, from + max);
			const truncated = from >= 0 && from + max < entries.length;
			return reply(
				200,
				`<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${pageEntries
					.map((e) =>
						e.folder
							? `<CommonPrefixes><Prefix>${escape(e.key)}</Prefix></CommonPrefixes>`
							: `<Contents><Key>${escape(e.key)}</Key><Size>${objects.get(e.key)!.body.length}</Size><LastModified>2026-12-10T12:00:00.000Z</LastModified></Contents>`
					)
					.join(
						''
					)}${truncated ? `<NextContinuationToken>${escape(pageEntries.at(-1)!.key)}</NextContinuationToken>` : ''}</ListBucketResult>`
			);
		}
		if (message.method === 'GET') {
			const found = objects.get(key);
			return found
				? reply(200, found.body, { 'content-type': found.type })
				: error(404, 'NoSuchKey');
		}
		if (message.method === 'PUT' && key) {
			objects.set(key, {
				body: message.body ?? Buffer.alloc(0),
				type: message.headers['content-type'] ?? 'binary/octet-stream'
			});
			return reply(200);
		}
		if (message.method === 'POST' && q.has('delete')) {
			const body = (message.body ?? Buffer.alloc(0)).toString('utf8');
			const md5 = createHash('md5')
				.update(message.body ?? '')
				.digest('base64');
			if (message.headers['content-md5'] !== md5) return error(400, 'InvalidDigest');
			for (const m of body.matchAll(/<Key>([^<]*)<\/Key>/g)) objects.delete(unescape(m[1]!));
			return reply(200, '<?xml version="1.0"?><DeleteResult></DeleteResult>');
		}
		return error(405, 'MethodNotAllowed');
	}

	return { send, objects, requests };
}
