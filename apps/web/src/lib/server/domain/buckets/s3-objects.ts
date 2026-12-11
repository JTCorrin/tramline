import { parseXml, text, type XmlNode } from '@tramline/adapter-aws/s3';
import { presignV4, signV4, type AccessKey } from '@tramline/adapter-aws/sigv4';
import type { BucketObject } from '@tramline/contracts';
import { createHash } from 'node:crypto';
import { AppError } from '../../api/errors';

/**
 * The object browser's S3 calls: list a folder, fetch, put and delete
 * objects, signed with SigV4 by the control plane. Where the request goes
 * is up to `send`: straight to a provider, or through the agent of the node
 * running a self-hosted bucket's Garage.
 */

export interface S3Target {
	/** e.g. `https://s3.eu-west-1.amazonaws.com`, or Garage's `http://<name>:3900`. */
	endpoint: string;
	bucket: string;
	region: string;
	/** The bucket in the path (`/bucket/key`), not the host. */
	pathStyle: boolean;
	key: AccessKey;
}

export interface S3Message {
	method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
	url: URL;
	headers: Record<string, string>;
	body: Buffer | null;
}

export interface S3Reply {
	status: number;
	headers: Record<string, string>;
	body: Buffer;
}

export type S3Send = (message: S3Message) => Promise<S3Reply>;

/** RFC 3986 encoding, as SigV4 and S3 want it. */
export const encode = (value: string) =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);

/** A key the browser can address: URLs would collapse `.` and `..` segments. */
export function checkKey(key: string) {
	if (!key || key.length > 1024)
		throw new AppError('validation_failed', 'Object keys are 1 to 1,024 characters');
	if (key.split('/').some((part) => part === '.' || part === '..')) {
		throw new AppError(
			'validation_failed',
			"The object browser can't reach a key with a `.` or `..` part; use an S3 client for it"
		);
	}
}

/** The URL of the bucket, or an object in it, and the path as SigV4 signs it. */
export function locate(target: S3Target, objectKey?: string, query: [string, string][] = []) {
	const base = new URL(target.endpoint);
	const keyPath = objectKey === undefined ? '' : objectKey.split('/').map(encode).join('/');
	const path = target.pathStyle ? `/${target.bucket}/${keyPath}` : `/${keyPath}`;
	const host = target.pathStyle ? base.host : `${target.bucket}.${base.host}`;
	const url = new URL(`${base.protocol}//${host}`);
	url.pathname = path;
	url.search = query.length
		? `?${query.map(([n, v]) => (v === '' ? encode(n) : `${encode(n)}=${encode(v)}`)).join('&')}`
		: '';
	return { url, canonicalPath: path };
}

const sha256 = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');

/** Signs and sends one request; throws S3's own message for an error response. */
async function call(
	send: S3Send,
	target: S3Target,
	method: S3Message['method'],
	where: ReturnType<typeof locate>,
	options: { body?: Buffer; headers?: Record<string, string>; now?: Date } = {}
): Promise<S3Reply> {
	const body = options.body ?? null;
	const headers = signV4({
		key: target.key,
		region: target.region,
		service: 's3',
		url: where.url,
		canonicalPath: where.canonicalPath,
		method,
		body: '',
		payloadHash: sha256(body ?? ''),
		headers: { ...options.headers, 'x-amz-content-sha256': sha256(body ?? '') },
		now: options.now ?? new Date()
	});
	const reply = await send({ method, url: where.url, headers, body });
	if (reply.status >= 300) {
		let message = `HTTP ${reply.status}`;
		try {
			const root = parseXml(reply.body.toString('utf8')).children[0];
			if (root?.name === 'Error') message = text(root, 'Message') || text(root, 'Code') || message;
		} catch {
			// not XML
		}
		throw new AppError(
			reply.status === 404 ? 'not_found' : 'conflict',
			`The bucket said: ${message}`
		);
	}
	return reply;
}

/** A child's exact text, untrimmed: object keys can start or end with spaces. */
const raw = (node: XmlNode, name: string) => node.children.find((c) => c.name === name)?.text;

/** One page of a folder: the objects in it and the folders one level down. */
export async function listFolder(
	send: S3Send,
	target: S3Target,
	options: { prefix: string; token?: string | null; max?: number; now?: Date }
) {
	const query: [string, string][] = [
		['list-type', '2'],
		['delimiter', '/'],
		['max-keys', String(options.max ?? 200)],
		['prefix', options.prefix],
		...(options.token ? ([['continuation-token', options.token]] as [string, string][]) : [])
	];
	const reply = await call(send, target, 'GET', locate(target, undefined, query), {
		now: options.now
	});
	const root = parseXml(reply.body.toString('utf8')).children[0];
	const children = root?.children ?? [];
	const objects: BucketObject[] = children
		.filter((c) => c.name === 'Contents')
		.map((c) => ({
			key: raw(c, 'Key') ?? '',
			size: Number(text(c, 'Size') ?? 0),
			lastModified: text(c, 'LastModified') ?? null
		}))
		// the folder's own placeholder object
		.filter((o) => o.key !== options.prefix);
	const folders = children
		.filter((c) => c.name === 'CommonPrefixes')
		.map((c) => raw(c, 'Prefix') ?? '')
		.filter(Boolean);
	const truncated = root ? text(root, 'IsTruncated') === 'true' : false;
	return {
		objects,
		folders,
		next: truncated ? (text(root!, 'NextContinuationToken') ?? null) : null
	};
}

/** An object's bytes, and its type. */
export async function getObject(send: S3Send, target: S3Target, key: string, now?: Date) {
	checkKey(key);
	const reply = await call(send, target, 'GET', locate(target, key), { now });
	return {
		body: reply.body,
		contentType: reply.headers['content-type'] ?? 'application/octet-stream'
	};
}

/** A URL that fetches the object, as a download, for `seconds`. */
export function presignGet(
	target: S3Target,
	key: string,
	filename: string,
	seconds = 300,
	now = new Date()
) {
	checkKey(key);
	const where = locate(target, key, [
		['response-content-disposition', `attachment; filename*=UTF-8''${encode(filename)}`]
	]);
	return presignV4({
		key: target.key,
		region: target.region,
		service: 's3',
		url: where.url,
		canonicalPath: where.canonicalPath,
		method: 'GET',
		expiresSeconds: seconds,
		now
	}).toString();
}

export async function putObject(
	send: S3Send,
	target: S3Target,
	key: string,
	body: Buffer,
	contentType: string,
	now?: Date
) {
	checkKey(key);
	await call(send, target, 'PUT', locate(target, key), {
		body,
		headers: { 'content-type': contentType },
		now
	});
}

const xmlEscape = (value: string) =>
	value.replace(
		/[<>&'"]/g,
		(c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!
	);

/** Deletes objects (up to 1,000), all or nothing as far as it can tell. */
export async function deleteObjects(send: S3Send, target: S3Target, keys: string[], now?: Date) {
	const body = Buffer.from(
		`<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${keys
			.map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`)
			.join('')}</Delete>`
	);
	const reply = await call(send, target, 'POST', locate(target, undefined, [['delete', '']]), {
		body,
		headers: {
			'content-type': 'application/xml',
			'content-md5': createHash('md5').update(body).digest('base64')
		},
		now
	});
	const root = parseXml(reply.body.toString('utf8')).children[0];
	const failed = (root?.children ?? []).find((c) => c.name === 'Error');
	if (failed) {
		throw new AppError(
			'conflict',
			`Couldn't delete ${raw(failed, 'Key')}: ${text(failed, 'Message') ?? text(failed, 'Code')}`
		);
	}
}
