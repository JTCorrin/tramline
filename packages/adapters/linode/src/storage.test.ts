import { s3Request } from '@tramline/adapter-aws/s3';
import { fakeS3Request, type FakeBucket } from '@tramline/adapter-aws/testing/fake-s3';
import { storageConformance } from '@tramline/adapter-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { linodeAdapter, type LinodeCredentials } from './index';
import { keyLabel, OBJECT_STORAGE_NOTE } from './storage';

/**
 * A fake Linode for buckets: the API's Object Storage endpoints, buckets
 * (with their size), access settings and keys, and the S3 API (checking
 * SigV4 against the keys the API hands out, each reaching only the buckets
 * in its `bucket_access`).
 */

const TOKEN = 'linode-test-token';
const NOW = new Date('2026-12-10T12:00:00Z');
const creds = (): LinodeCredentials => ({ token: TOKEN }) as LinodeCredentials;

interface Key {
	id: number;
	label: string;
	access_key: string;
	limited: boolean;
	bucket_access: { region: string; bucket_name: string; permissions: string }[] | null;
}
interface Bucket extends FakeBucket {
	/** The Linode region; FakeBucket's `region` is the endpoint's name, as S3 sees it. */
	linodeRegion: string;
	endpointType: string;
	acl: string | null;
	cors: boolean;
}

const ENDPOINTS = [
	{ region: 'us-east', endpoint_type: 'E1', s3_endpoint: 'us-east-1.linodeobjects.com' },
	{ region: 'us-iad', endpoint_type: 'E3', s3_endpoint: 'us-iad-10.linodeobjects.com' },
	{ region: 'gb-lon', endpoint_type: 'E2', s3_endpoint: null }
];

let buckets: Map<string, Bucket>;
let secrets: Map<string, string>;
let keys: Map<number, Key>;
let calls: string[];
let seq: number;

beforeEach(() => {
	buckets = new Map();
	secrets = new Map();
	keys = new Map([
		// someone's unlimited key, which revoking must never touch
		[1, { id: 1, label: 'mine', access_key: 'MINE', limited: false, bucket_access: null }]
	]);
	calls = [];
	seq = 1;
});

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const notFound = () => json({ errors: [{ reason: 'Not found' }] }, 404);

const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
	const url = new URL(String(input));
	const method = init.method ?? 'GET';
	if (url.hostname.endsWith('.linodeobjects.com')) {
		calls.push(`s3 ${method} ${url.hostname.split('.')[0]}${url.search}`);
		return fakeS3Request(url, init, {
			buckets,
			secrets,
			allowed: (key, bucket) =>
				[...keys.values()].some(
					(k) =>
						k.access_key === key &&
						k.bucket_access?.some((a) => a.bucket_name === bucket && a.permissions === 'read_write')
				)
		});
	}
	expect(url.origin).toBe('https://api.linode.com');
	expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
	const path = url.pathname.replace('/v4/', '');
	const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
	calls.push(`api ${method} ${path}`);
	const page = <T>(all: T[]) => json({ data: all, page: 1, pages: 1, results: all.length });
	if (path === 'object-storage/endpoints') return page(ENDPOINTS);
	if (path === 'object-storage/buckets' && method === 'POST') {
		const label = body.label as string;
		if (label === 'tl-taken' || buckets.has(label)) {
			return json({ errors: [{ field: 'label', reason: 'Label already in use.' }] }, 400);
		}
		const endpoint = ENDPOINTS.find(
			(e) => e.region === body.region && e.endpoint_type === body.endpoint_type
		)!;
		buckets.set(label, {
			region: endpoint.s3_endpoint!.split('.')[0]!,
			linodeRegion: endpoint.region,
			endpointType: endpoint.endpoint_type,
			owner: 'account',
			acl: body.acl as string,
			cors: body.cors_enabled as boolean,
			objects: new Map()
		});
		return json({ label });
	}
	const b = path.match(/^object-storage\/buckets\/([^/]+)\/([^/]+)(\/access)?$/);
	if (b) {
		const found = buckets.get(decodeURIComponent(b[2]!));
		if (!found || found.linodeRegion !== b[1]) return notFound();
		if (b[3] && method === 'PUT') {
			found.acl = body.acl as string;
			found.cors = body.cors_enabled as boolean;
			return json({});
		}
		if (method === 'GET') {
			const sizes = [...found.objects.values()].map((v) => v.at(-1)!);
			return json({ label: b[2], objects: sizes.length, size: sizes.reduce((x, y) => x + y, 0) });
		}
		if (method === 'DELETE') {
			if (found.objects.size) {
				return json({ errors: [{ reason: 'Bucket must be empty' }] }, 400);
			}
			buckets.delete(b[2]!);
			return json({});
		}
	}
	if (path === 'object-storage/keys' && method === 'GET') return page([...keys.values()]);
	if (path === 'object-storage/keys' && method === 'POST') {
		const access = body.bucket_access as Key['bucket_access'];
		expect(access).toHaveLength(1);
		expect(String(body.label).length).toBeLessThanOrEqual(50);
		const id = ++seq;
		const key: Key = {
			id,
			label: body.label as string,
			access_key: `LINODEKEY${String(id).padStart(11, '0')}`,
			limited: true,
			bucket_access: access
		};
		keys.set(id, key);
		secrets.set(key.access_key, `linode-secret-${id}`);
		return json({ ...key, secret_key: `linode-secret-${id}` });
	}
	const k = path.match(/^object-storage\/keys\/(\d+)$/);
	if (k) {
		const key = keys.get(Number(k[1]));
		if (!key) return notFound();
		if (method === 'GET') return json(key);
		if (method === 'DELETE') {
			keys.delete(key.id);
			secrets.delete(key.access_key);
			return json({});
		}
	}
	throw new Error(`unexpected ${method} ${url.href}`);
}) as typeof fetch;

const adapter = () => linodeAdapter({ fetch: fetcher, now: () => NOW });
const storage = () => adapter().storage!;
const bucket = { name: 'tl-01abcdefgh-01ijklmnop', region: 'us-iad-10' };

describe('Linode Object Storage buckets', () => {
	it('passes the storage conformance suite with a key that reaches only its bucket', async () => {
		const steps = await storageConformance(adapter(), {
			credentials: creds(),
			region: 'us-east-1',
			useKey: async ({ bucket: made, otherBucket, key }) => {
				const list = (name: string) =>
					s3Request({
						key,
						host: `${name}.us-east-1.linodeobjects.com`,
						region: 'us-east-1',
						method: 'GET',
						query: '?list-type=2',
						fetch: fetcher,
						now: NOW
					});
				await list(made.name);
				await expect(list(otherBucket.name)).rejects.toThrow('AccessDenied');
			}
		});
		expect(steps).toContain('revokeKey');
		expect(buckets.size).toBe(0);
		expect([...keys.keys()]).toEqual([1]);
	});

	it('offers each S3 endpoint as a region, and says what Object Storage costs', async () => {
		const s = storage();
		expect(s.keyScope).toBe('service');
		expect(s.encryptedAtRest).toBe(false);
		expect(s.note).toBe(OBJECT_STORAGE_NOTE);
		expect(OBJECT_STORAGE_NOTE).toContain('$5 a month');
		expect(await s.listRegions(creds())).toEqual([
			{ id: 'us-east-1', name: 'us-east-1 (us-east, E1)' },
			{ id: 'us-iad-10', name: 'us-iad-10 (us-iad, E3)' }
		]);
		expect(s.endpoint('us-iad-10')).toBe('https://us-iad-10.linodeobjects.com');
	});

	it('makes a private bucket at the chosen endpoint, again without harm', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		buckets.get(bucket.name)!.acl = 'public-read';
		await s.createBucket(creds(), bucket);
		expect(buckets.get(bucket.name)).toMatchObject({
			linodeRegion: 'us-iad',
			endpointType: 'E3',
			acl: 'private',
			cors: false
		});
	});

	it('refuses foreign names, unknown endpoints, and a name someone else has', async () => {
		const s = storage();
		await expect(s.createBucket(creds(), { ...bucket, name: 'theirs' })).rejects.toThrow(
			"theirs isn't one of Tramline's buckets"
		);
		await expect(s.createBucket(creds(), { ...bucket, region: 'mars-1' })).rejects.toThrow(
			'Linode has no Object Storage endpoint mars-1'
		);
		await expect(s.createBucket(creds(), { ...bucket, region: 'Bad/Region' })).rejects.toThrow(
			'Invalid region'
		);
		await expect(s.createBucket(creds(), { ...bucket, name: 'tl-taken' })).rejects.toThrow(
			'Label already in use'
		);
	});

	it('gives each key read and write on its one bucket, and replaces a lost one', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const first = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		const label = keyLabel(bucket.name, 'tramline-svc_01xyz');
		expect(label).toMatch(/^tl-01abcdefgh-01ijklmnop-[0-9a-f]{16}$/);
		expect(keys.get(Number(first.id))).toMatchObject({
			label,
			limited: true,
			bucket_access: [{ region: 'us-iad', bucket_name: bucket.name, permissions: 'read_write' }]
		});
		expect(first.secretAccessKey).toBe(secrets.get(first.accessKeyId));
		const again = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		expect(keys.has(Number(first.id))).toBe(false);
		expect(keys.get(Number(again.id))?.label).toBe(label);
		// a different service, a different key
		expect(keyLabel(bucket.name, 'tramline-svc_02xyz')).not.toBe(label);
	});

	it('revokes only keys it made for the bucket, and a gone key is fine', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const key = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		await expect(s.revokeKey(creds(), bucket, '1')).rejects.toThrow(
			`1 isn't a key Tramline made for ${bucket.name}`
		);
		await expect(s.revokeKey(creds(), bucket, 'abc')).rejects.toThrow("abc isn't a Linode key ID");
		await s.revokeKey(creds(), bucket, key.id);
		await s.revokeKey(creds(), bucket, key.id);
		expect([...keys.keys()]).toEqual([1]);
	});

	it('empties a bucket with a key just for that, then deletes it', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const objects = buckets.get(bucket.name)!.objects;
		objects.set('a.txt', [1, 2]);
		objects.set('dir/b & <c>.txt', [30]);
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 2, bytes: 32 });
		await expect(s.deleteBucket(creds(), bucket)).rejects.toThrow('Bucket must be empty');
		await s.emptyBucket(creds(), bucket);
		expect(objects.size).toBe(0);
		// the emptying key is gone again
		expect([...keys.keys()]).toEqual([1]);
		expect(calls.filter((c) => c.startsWith('api POST object-storage/keys'))).toHaveLength(1);
		await s.deleteBucket(creds(), bucket);
		await s.deleteBucket(creds(), bucket);
		await s.emptyBucket(creds(), bucket);
		expect(buckets.has(bucket.name)).toBe(false);
	});

	it('deletes the emptying key even when emptying fails', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		buckets.get(bucket.name)!.objects.set('a', [1]);
		// the S3 API refuses the key, as a misconfigured endpoint would
		buckets.get(bucket.name)!.region = 'elsewhere-1';
		await expect(s.emptyBucket(creds(), bucket)).rejects.toThrow('PermanentRedirect');
		expect([...keys.keys()]).toEqual([1]);
	});
});

// a real account: TRAMLINE_LINODE_TOKEN with Object Storage Read/Write
describe.skipIf(!process.env.TRAMLINE_LINODE_BUCKETS)('Linode buckets against Linode', () => {
	it('passes the storage conformance suite', { timeout: 5 * 60_000 }, async () => {
		const steps = await storageConformance(linodeAdapter(), {
			credentials: { token: process.env.TRAMLINE_LINODE_TOKEN! } as LinodeCredentials,
			region: process.env.TRAMLINE_LINODE_BUCKET_REGION ?? 'us-east-1'
		});
		expect(steps).toContain('emptyBucket and deleteBucket');
	});
});
