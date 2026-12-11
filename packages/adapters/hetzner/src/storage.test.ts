import { s3Request } from '@tramline/adapter-aws/s3';
import { fakeS3Request, type FakeBucket } from '@tramline/adapter-aws/testing/fake-s3';
import { storageConformance } from '@tramline/adapter-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { hetznerAdapter, type HetznerCredentials } from './index';
import { ACCOUNT_KEY_ID, LIST_PAGES, OBJECT_STORAGE_NOTE } from './storage';

/**
 * Hetzner Object Storage, faked by the shared fake S3: it checks every
 * request's SigV4 signature against the account's one key (and someone
 * else's), and that key reaches every bucket in the project, as Hetzner's do.
 */

const ACCESS = 'FAKEHETZNERS3KEY';
const SECRET = 'fake-hetzner-s3-secret';
const NOW = new Date('2026-12-10T12:00:00Z');
const creds = (overrides: Partial<HetznerCredentials> = {}): HetznerCredentials => ({
	token: 'hetzner-test-token',
	image: 'ubuntu-24.04',
	s3AccessKey: ACCESS,
	s3SecretKey: SECRET,
	...overrides
});

let buckets: Map<string, FakeBucket>;
let secrets: Map<string, string>;
let calls: string[];

beforeEach(() => {
	buckets = new Map();
	secrets = new Map([
		[ACCESS, SECRET],
		['SOMEONEELSE', 'someone-else-secret']
	]);
	calls = [];
});

const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
	const url = new URL(String(input));
	expect(url.hostname).toMatch(/^[a-z0-9-]+\.(fsn1|hel1|nbg1)\.your-objectstorage\.com$/);
	calls.push(`${init.method ?? 'GET'} ${url.hostname.split('.')[0]}${url.search}`);
	return fakeS3Request(url, init, {
		buckets,
		secrets,
		// a project's key reaches every bucket in the project
		allowed: (key, _bucket, info) => !info || (key === ACCESS) === (info.owner === ACCESS)
	});
}) as typeof fetch;

const adapter = hetznerAdapter({ fetch: fetcher, now: () => NOW });
const storage = adapter.storage!;
const bucket = { name: 'tl-files', region: 'fsn1' };

describe('Hetzner buckets', () => {
	it('pass the storage conformance suite, with the account key shared', async () => {
		const steps = await storageConformance(adapter, {
			credentials: creds(),
			bucket: 'tl-conformance',
			region: 'nbg1',
			useKey: async ({ bucket, key }) => {
				expect(key).toEqual({ id: ACCOUNT_KEY_ID, accessKeyId: ACCESS, secretAccessKey: SECRET });
				await s3Request({
					key,
					host: `${bucket.name}.${bucket.region}.your-objectstorage.com`,
					region: bucket.region,
					method: 'GET',
					query: '?list-type=2',
					fetch: fetcher,
					now: NOW
				});
			}
		});
		expect(steps).toContain('revokeKey');
		expect(buckets.size).toBe(0);
		expect(storage).toMatchObject({ keyScope: 'account', encryptedAtRest: false });
		expect(storage.note).toBe(OBJECT_STORAGE_NOTE);
		expect(storage.note).toContain('€6.49 a month');
	});

	it('offer the three locations, each its own endpoint', async () => {
		expect(await storage.listRegions(creds())).toEqual([
			{ id: 'fsn1', name: 'fsn1 (Falkenstein)' },
			{ id: 'hel1', name: 'hel1 (Helsinki)' },
			{ id: 'nbg1', name: 'nbg1 (Nuremberg)' }
		]);
		expect(storage.endpoint('hel1')).toBe('https://hel1.your-objectstorage.com');
	});

	it("need the account's S3 key, and say where to add it", async () => {
		const none = creds({ s3AccessKey: undefined, s3SecretKey: undefined });
		await expect(storage.listRegions(none)).rejects.toThrow(/need an S3 key: edit the account/);
		await expect(storage.createBucket(none, bucket)).rejects.toThrow(/need an S3 key/);
		await expect(storage.issueKey(none, bucket, 'tramline-x')).rejects.toThrow(/need an S3 key/);
		expect(adapter.credentials.safeParse(none).success).toBe(true);
		expect(adapter.credentials.safeParse(creds({ s3AccessKey: 'has spaces' })).success).toBe(false);
	});

	it('are made private, made again safely, and refuse names that are taken', async () => {
		await storage.createBucket(creds(), bucket);
		await storage.createBucket(creds(), bucket);
		expect(buckets.get('tl-files')).toMatchObject({ region: 'fsn1', acl: 'private' });

		buckets.set('tl-taken', {
			region: 'fsn1',
			owner: 'SOMEONEELSE',
			acl: null,
			objects: new Map()
		});
		await expect(storage.createBucket(creds(), { ...bucket, name: 'tl-taken' })).rejects.toThrow(
			'Someone else already has a Hetzner bucket named tl-taken'
		);
		await expect(storage.createBucket(creds(), { ...bucket, name: 'photos' })).rejects.toThrow(
			/isn't one of Tramline's buckets/
		);
		await expect(storage.createBucket(creds(), { ...bucket, region: 'ash' })).rejects.toThrow(
			'Hetzner has no Object Storage in ash'
		);
	});

	it('give every bucket the same key, and never revoke it', async () => {
		await storage.createBucket(creds(), bucket);
		const a = await storage.issueKey(creds(), bucket, 'tramline-a');
		const b = await storage.issueKey(creds(), { ...bucket, name: 'tl-other' }, 'tramline-b');
		expect(a).toEqual(b);
		calls = [];
		await storage.revokeKey(creds(), bucket, a.id);
		expect(calls).toEqual([]);
		await expect(storage.revokeKey(creds(), { ...bucket, name: 'x' }, a.id)).rejects.toThrow(
			/isn't one of Tramline's buckets/
		);
	});

	it('count what they hold by listing, and are emptied and deleted', async () => {
		await storage.createBucket(creds(), bucket);
		const objects = buckets.get('tl-files')!.objects;
		objects.set('a.txt', [10]);
		objects.set('b.txt', [5, 20]);
		expect(await storage.usage(creds(), bucket)).toEqual({ objects: 2, bytes: 30 });
		expect(LIST_PAGES).toBe(50);
		await storage.emptyBucket(creds(), bucket);
		expect(objects.size).toBe(0);
		await storage.deleteBucket(creds(), bucket);
		await storage.deleteBucket(creds(), bucket);
		await storage.emptyBucket(creds(), bucket);
		expect(buckets.size).toBe(0);
	});
});

// a real project: TRAMLINE_HETZNER_S3_KEY and TRAMLINE_HETZNER_S3_SECRET, from a project only Tramline uses
describe.skipIf(!process.env.TRAMLINE_HETZNER_S3_SECRET)('Hetzner buckets against Hetzner', () => {
	it('pass the storage conformance suite', { timeout: 5 * 60_000 }, async () => {
		const steps = await storageConformance(hetznerAdapter(), {
			credentials: creds({
				s3AccessKey: process.env.TRAMLINE_HETZNER_S3_KEY!,
				s3SecretKey: process.env.TRAMLINE_HETZNER_S3_SECRET!
			}),
			region: process.env.TRAMLINE_HETZNER_S3_LOCATION ?? 'fsn1'
		});
		expect(steps).toContain('revokeKey');
	});
});
