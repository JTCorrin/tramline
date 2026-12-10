import { fakeS3Request, type FakeBucket } from '@tramline/adapter-aws/testing/fake-s3';
import { s3Request } from '@tramline/adapter-aws/s3';
import { storageConformance } from '@tramline/adapter-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { digitalOceanAdapter, type DigitalOceanCredentials } from './index';
import { keyName, LIST_PAGES, SPACES_NOTE } from './storage';

/**
 * A fake DigitalOcean for buckets: Spaces' S3 API (checking SigV4 against
 * the account's Spaces key and the keys it hands out) and the API's
 * `/v2/spaces/keys`, whose keys reach only the buckets they're granted.
 */

const TOKEN = 'dop_v1_test';
const SPACES_KEY = 'DO00ACCOUNTKEY000000';
const SPACES_SECRET = 'account-spaces-secret';
const NOW = new Date('2026-12-10T12:00:00Z');

const creds = (overrides: Partial<DigitalOceanCredentials> = {}): DigitalOceanCredentials => ({
	token: TOKEN,
	image: 'ubuntu-24-04-x64',
	spacesAccessKey: SPACES_KEY,
	spacesSecretKey: SPACES_SECRET,
	...overrides
});

interface Key {
	name: string;
	access_key: string;
	grants: { bucket: string; permission: string }[];
}

let buckets: Map<string, FakeBucket>;
let secrets: Map<string, string>;
let keys: Map<string, Key>;
let calls: string[];
let seq: number;

beforeEach(() => {
	buckets = new Map([
		['tl-taken', { region: 'nyc3', owner: 'DO00SOMEONEELSE00000', acl: null, objects: new Map() }]
	]);
	secrets = new Map([[SPACES_KEY, SPACES_SECRET]]);
	keys = new Map([
		// the account's own full-access key, which revoking must never touch
		[
			SPACES_KEY,
			{ name: 'mine', access_key: SPACES_KEY, grants: [{ bucket: '', permission: 'fullaccess' }] }
		]
	]);
	calls = [];
	seq = 0;
});

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
	const url = new URL(String(input));
	const method = init.method ?? 'GET';
	if (url.hostname.endsWith('.digitaloceanspaces.com')) {
		calls.push(`spaces ${method} ${url.hostname.split('.')[0]}${url.search}`);
		return fakeS3Request(url, init, {
			buckets,
			secrets,
			allowed: (key, bucket, info) => {
				const grants = keys.get(key)?.grants ?? [];
				// a full-access key reaches the account's buckets, not someone else's
				return (
					info?.owner === key ||
					grants.some(
						(g) =>
							g.bucket === bucket || (g.permission === 'fullaccess' && info?.owner === SPACES_KEY)
					)
				);
			}
		});
	}
	expect(url.origin).toBe('https://api.digitalocean.com');
	expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
	const path = url.pathname.replace('/v2/', '');
	calls.push(`api ${method} ${path}`);
	if (path === 'spaces/keys' && method === 'GET') {
		const all = [...keys.values()];
		const per = Number(url.searchParams.get('per_page'));
		const page = Number(url.searchParams.get('page'));
		return json({
			keys: all.slice((page - 1) * per, page * per),
			links: page * per < all.length ? { pages: { next: 'x' } } : {}
		});
	}
	if (path === 'spaces/keys' && method === 'POST') {
		const body = JSON.parse(String(init.body)) as Omit<Key, 'access_key'>;
		expect(body.grants).toHaveLength(1);
		const access_key = `DO00${String(++seq).padStart(16, '0')}`;
		const secret_key = `bucket-secret-${seq}`;
		keys.set(access_key, { ...body, access_key });
		secrets.set(access_key, secret_key);
		return json({ key: { ...body, access_key, secret_key } }, 201);
	}
	const one = path.match(/^spaces\/keys\/(.+)$/);
	if (one) {
		const key = keys.get(decodeURIComponent(one[1]!));
		if (!key)
			return json(
				{ id: 'not_found', message: 'The resource you requested could not be found.' },
				404
			);
		if (method === 'GET') return json({ key });
		if (method === 'DELETE') {
			keys.delete(key.access_key);
			secrets.delete(key.access_key);
			return new Response(null, { status: 204 });
		}
	}
	throw new Error(`unexpected ${method} ${url.href}`);
}) as typeof fetch;

const adapter = () => digitalOceanAdapter({ fetch: fetcher, now: () => NOW });
const storage = () => adapter().storage!;
const bucket = { name: 'tl-01abcdefgh-01ijklmnop', region: 'ams3' };

describe('DigitalOcean Spaces buckets', () => {
	it('passes the storage conformance suite with a key that reaches only its bucket', async () => {
		const steps = await storageConformance(adapter(), {
			credentials: creds(),
			region: 'fra1',
			useKey: async ({ bucket: made, otherBucket, key }) => {
				const list = (name: string) =>
					s3Request({
						key,
						host: `${name}.fra1.digitaloceanspaces.com`,
						region: 'fra1',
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
		expect([...buckets.keys()]).toEqual(['tl-taken']);
		expect([...keys.keys()]).toEqual([SPACES_KEY]);
	});

	it('says what Spaces costs, where it is, and how S3 clients reach it', async () => {
		const s = storage();
		expect(s.keyScope).toBe('service');
		expect(s.encryptedAtRest).toBe(true);
		expect(s.note).toBe(SPACES_NOTE);
		expect(SPACES_NOTE).toContain('$5 a month');
		expect(s.endpoint('ams3')).toBe('https://ams3.digitaloceanspaces.com');
		const regions = await s.listRegions(creds());
		expect(regions.map((r) => r.id)).toContain('nyc3');
		expect(regions.find((r) => r.id === 'ams3')?.name).toBe('ams3 (Amsterdam)');
	});

	it('makes a private bucket with the account’s Spaces key, again without harm', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		await s.createBucket(creds(), bucket);
		expect(buckets.get(bucket.name)).toMatchObject({
			region: 'ams3',
			owner: SPACES_KEY,
			acl: 'private'
		});
		expect(calls.filter((c) => c.startsWith('spaces PUT'))).toEqual([
			`spaces PUT ${bucket.name}`,
			`spaces PUT ${bucket.name}?acl`,
			`spaces PUT ${bucket.name}`,
			`spaces PUT ${bucket.name}?acl`
		]);
	});

	it('refuses foreign names, regions without Spaces, a taken name, and an account with no Spaces key', async () => {
		const s = storage();
		await expect(s.createBucket(creds(), { name: 'theirs', region: 'ams3' })).rejects.toThrow(
			"theirs isn't one of Tramline's buckets"
		);
		await expect(s.createBucket(creds(), { ...bucket, region: 'nyc1' })).rejects.toThrow(
			"Spaces isn't offered in nyc1"
		);
		await expect(s.createBucket(creds(), { name: 'tl-taken', region: 'nyc3' })).rejects.toThrow(
			'Someone else already has a Spaces bucket named tl-taken in nyc3'
		);
		await expect(
			s.createBucket(creds({ spacesAccessKey: undefined, spacesSecretKey: undefined }), bucket)
		).rejects.toThrow('need the account’s Spaces access key');
		secrets.set(SPACES_KEY, 'rotated');
		await expect(s.createBucket(creds(), bucket)).rejects.toThrow('Spaces: SignatureDoesNotMatch');
	});

	it('accepts Spaces keys in the credentials, both optional', () => {
		const schema = adapter().credentials;
		expect(schema.safeParse({ token: TOKEN }).success).toBe(true);
		expect(schema.safeParse(creds()).success).toBe(true);
		expect(schema.safeParse(creds({ spacesAccessKey: 'not a key' })).success).toBe(false);
	});

	it('gives each key one grant, read and write on its bucket, and replaces a lost one', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const first = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		expect(first).toEqual({
			id: first.accessKeyId,
			accessKeyId: expect.stringMatching(/^DO00\d{16}$/),
			secretAccessKey: secrets.get(first.accessKeyId)
		});
		const name = keyName(bucket.name, 'tramline-svc_01xyz');
		expect(name).toBe('tl-01abcdefgh-01ijklmnop-svc_01xyz');
		expect(keys.get(first.id)).toEqual({
			name,
			access_key: first.id,
			grants: [{ bucket: bucket.name, permission: 'readwrite' }]
		});
		// an attempt that lost its secret: the old key goes, a new one comes
		const again = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		expect(keys.has(first.id)).toBe(false);
		expect(keys.get(again.id)?.name).toBe(name);
	});

	it('revokes only keys it made for the bucket, and a gone key is fine', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const key = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		await expect(s.revokeKey(creds(), bucket, SPACES_KEY)).rejects.toThrow(
			`${SPACES_KEY} isn't a key Tramline made for ${bucket.name}`
		);
		await expect(
			s.revokeKey(creds(), { ...bucket, name: 'tl-other-bucket' }, key.id)
		).rejects.toThrow("isn't a key Tramline made for tl-other-bucket");
		await s.revokeKey(creds(), bucket, key.id);
		await s.revokeKey(creds(), bucket, key.id);
		expect([...keys.keys()]).toEqual([SPACES_KEY]);
	});

	it('empties every version, deletes the bucket, and counts what is in it', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const objects = buckets.get(bucket.name)!.objects;
		objects.set('a.txt', [1, 2]);
		objects.set('dir/b & <c>.txt', [30]);
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 2, bytes: 32 });
		await expect(s.deleteBucket(creds(), bucket)).rejects.toThrow('Spaces: BucketNotEmpty');
		await s.emptyBucket(creds(), bucket);
		expect(objects.size).toBe(0);
		await s.deleteBucket(creds(), bucket);
		await s.deleteBucket(creds(), bucket);
		await s.emptyBucket(creds(), bucket);
		expect(buckets.has(bucket.name)).toBe(false);
	});

	it('counts a big bucket as far as it lists', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const objects = buckets.get(bucket.name)!.objects;
		for (let i = 0; i < LIST_PAGES * 1000 + 5; i++) objects.set(`k${i}`, [2]);
		expect(await s.usage(creds(), bucket)).toEqual({
			objects: LIST_PAGES * 1000,
			bytes: LIST_PAGES * 2000
		});
	});
});

// a real account: TRAMLINE_DIGITALOCEAN_TOKEN plus a Full Access Spaces key
describe.skipIf(!process.env.TRAMLINE_DIGITALOCEAN_SPACES_KEY)(
	'Spaces buckets against DigitalOcean',
	() => {
		it('passes the storage conformance suite', { timeout: 5 * 60_000 }, async () => {
			const steps = await storageConformance(digitalOceanAdapter(), {
				credentials: creds({
					token: process.env.TRAMLINE_DIGITALOCEAN_TOKEN!,
					spacesAccessKey: process.env.TRAMLINE_DIGITALOCEAN_SPACES_KEY!,
					spacesSecretKey: process.env.TRAMLINE_DIGITALOCEAN_SPACES_SECRET!
				}),
				region: process.env.TRAMLINE_DIGITALOCEAN_SPACES_REGION ?? 'ams3'
			});
			expect(steps).toContain('emptyBucket and deleteBucket');
		});
	}
);
