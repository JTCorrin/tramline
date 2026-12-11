import { s3Request } from '@tramline/adapter-aws/s3';
import { fakeS3Request, type FakeBucket } from '@tramline/adapter-aws/testing/fake-s3';
import { storageConformance } from '@tramline/adapter-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { lightsailAdapter, type LightsailCredentials } from './index';
import { LIGHTSAIL_BUCKET_NOTE, MAX_KEYS } from './storage';

/**
 * A fake Lightsail for buckets: the bucket actions of its JSON API (buckets
 * with tags, plans, access rules and at most two keys, and their metrics),
 * and the S3 API, which checks SigV4 against those keys, each reaching only
 * its own bucket.
 */

const creds = (): LightsailCredentials => ({
	accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
	secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
});
const NOW = new Date('2026-12-10T12:00:00Z');

interface Bucket extends FakeBucket {
	tags: { key: string; value?: string }[];
	bundleId: string;
	accessRules: Record<string, unknown> | null;
	keys: string[];
}

let buckets: Map<string, Bucket>;
let secrets: Map<string, string>;
let calls: string[];
let seq: number;
let metrics: Record<string, { average: number; timestamp: number }[]>;

beforeEach(() => {
	buckets = new Map();
	secrets = new Map();
	calls = [];
	seq = 0;
	metrics = {};
});

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const error = (status: number, type: string, message = type) =>
	json({ __type: type, message }, status);

const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
	const url = new URL(String(input));
	const s3 = url.hostname.match(/^([a-z0-9.-]+)\.s3\.([a-z0-9-]+)\.amazonaws\.com$/);
	if (s3) {
		calls.push(`s3 ${init.method ?? 'GET'} ${s3[1]}${url.search}`);
		return fakeS3Request(url, init, {
			buckets,
			secrets,
			locate: () => ({ name: s3[1]!, region: s3[2]! }),
			allowed: (key, bucket) => !!buckets.get(bucket)?.keys.includes(key)
		});
	}
	const region = url.hostname.match(/^lightsail\.([a-z0-9-]+)\.amazonaws\.com$/)![1]!;
	const action = new Headers(init.headers).get('x-amz-target')!.split('.')[1]!;
	const body = JSON.parse(String(init.body)) as Record<string, unknown>;
	calls.push(`${region} ${action}`);
	const name = body.bucketName as string;
	const found = buckets.get(name);
	switch (action) {
		case 'GetRegions':
			return json({ regions: [{ name: 'eu-west-2', displayName: 'London' }] });
		case 'GetBucketBundles':
			return json({
				bundles: [
					{ bundleId: 'medium_1_0', price: 3, isActive: true },
					{ bundleId: 'old_0_1', price: 0.5, isActive: false },
					{ bundleId: 'small_1_0', price: 1, isActive: true }
				]
			});
		case 'GetBuckets':
			return found
				? json({ buckets: [{ name, tags: found.tags }] })
				: error(400, 'NotFoundException', `${name} not found`);
		case 'CreateBucket':
			if (found) return error(400, 'InvalidInputException', 'already exists');
			buckets.set(name, {
				region,
				owner: 'lightsail',
				acl: null,
				objects: new Map(),
				tags: body.tags as Bucket['tags'],
				bundleId: body.bundleId as string,
				accessRules: null,
				keys: []
			});
			return json({ bucket: { name }, operations: [] });
		case 'UpdateBucket':
			found!.accessRules = body.accessRules as Record<string, unknown>;
			return json({ operations: [] });
		case 'DeleteBucket':
			if (!found) return error(400, 'NotFoundException');
			expect(body.forceDelete).toBe(true);
			buckets.delete(name);
			return json({ operations: [] });
		case 'GetBucketAccessKeys':
			return json({ accessKeys: found!.keys.map((accessKeyId) => ({ accessKeyId })) });
		case 'CreateBucketAccessKey': {
			if (found!.keys.length >= MAX_KEYS) return error(400, 'InvalidInputException', 'limit');
			const accessKeyId = `FAKEBUCKETKEY${++seq}`;
			const secret = `example-secret-${seq}`;
			secrets.set(accessKeyId, secret);
			found!.keys.push(accessKeyId);
			return json({ accessKey: { accessKeyId, secretAccessKey: secret } });
		}
		case 'DeleteBucketAccessKey':
			if (!found?.keys.includes(body.accessKeyId as string)) return error(400, 'NotFoundException');
			found.keys = found.keys.filter((k) => k !== body.accessKeyId);
			secrets.delete(body.accessKeyId as string);
			return json({ operations: [] });
		case 'GetBucketMetricData':
			expect(body).toMatchObject({ period: 86_400, statistics: ['Average'] });
			return json({ metricData: metrics[body.metricName as string] ?? [] });
	}
	throw new Error(`unexpected ${action}`);
}) as typeof fetch;

const adapter = lightsailAdapter({ fetch: fetcher, now: () => NOW });
const storage = adapter.storage!;
const bucket = { name: 'tl-files', region: 'eu-west-2' };

describe('Lightsail buckets', () => {
	it('pass the storage conformance suite, a key reaching its own bucket only', async () => {
		const steps = await storageConformance(adapter, {
			credentials: creds(),
			bucket: 'tl-conformance',
			useKey: async ({ bucket, otherBucket, key }) => {
				const list = (name: string) =>
					s3Request({
						key,
						host: `${name}.s3.${bucket.region}.amazonaws.com`,
						region: bucket.region,
						method: 'GET',
						query: '?list-type=2',
						fetch: fetcher,
						now: NOW
					});
				await list(bucket.name);
				await expect(list(otherBucket.name)).rejects.toThrow('AccessDenied');
			}
		});
		expect(steps).toContain('revokeKey');
		expect(buckets.size).toBe(0);
		expect(storage).toMatchObject({ keyScope: 'bucket', encryptedAtRest: true });
		expect(storage.note).toBe(LIGHTSAIL_BUCKET_NOTE);
	});

	it('are made on the cheapest plan, tagged and private, and made again safely', async () => {
		await storage.createBucket(creds(), bucket);
		await storage.createBucket(creds(), bucket);
		expect(buckets.get('tl-files')).toMatchObject({
			bundleId: 'small_1_0',
			tags: [{ key: 'tramline', value: 'bucket' }],
			accessRules: { getObject: 'private', allowPublicOverrides: false }
		});
		expect(calls.filter((c) => c.endsWith('CreateBucket'))).toHaveLength(1);
		expect(storage.endpoint('eu-west-2')).toBe('https://s3.eu-west-2.amazonaws.com');
		expect(await storage.listRegions(creds())).toEqual([
			{ id: 'eu-west-2', name: 'eu-west-2 (London)' }
		]);
	});

	it("leave alone buckets that aren't Tramline's", async () => {
		await expect(storage.createBucket(creds(), { ...bucket, name: 'photos' })).rejects.toThrow(
			/isn't one of Tramline's buckets/
		);
		buckets.set('tl-theirs', {
			region: 'eu-west-2',
			owner: 'someone',
			acl: null,
			objects: new Map(),
			tags: [],
			bundleId: 'small_1_0',
			accessRules: null,
			keys: []
		});
		const theirs = { ...bucket, name: 'tl-theirs' };
		await expect(storage.createBucket(creds(), theirs)).rejects.toThrow(/isn't tagged/);
		await expect(storage.deleteBucket(creds(), theirs)).rejects.toThrow(/isn't tagged/);
		expect(buckets.has('tl-theirs')).toBe(true);
	});

	it('give at most two keys, and say what to do past that', async () => {
		await storage.createBucket(creds(), bucket);
		await storage.issueKey(creds(), bucket, 'tramline-a');
		await storage.issueKey(creds(), bucket, 'tramline-b');
		await expect(storage.issueKey(creds(), bucket, 'tramline-c')).rejects.toThrow(
			/already has 2 access keys, Lightsail's limit/
		);
		await expect(
			storage.issueKey(creds(), { ...bucket, name: 'tl-none' }, 'tramline-a')
		).rejects.toThrow('There is no bucket tl-none');
	});

	it('are emptied with a key just for that, then deleted', async () => {
		await storage.createBucket(creds(), bucket);
		buckets.get('tl-files')!.objects.set('a.txt', [10, 20]);
		await storage.emptyBucket(creds(), bucket);
		expect(buckets.get('tl-files')!.objects.size).toBe(0);
		expect(buckets.get('tl-files')!.keys).toEqual([]);
		await storage.deleteBucket(creds(), bucket);
		await storage.deleteBucket(creds(), bucket);
		await storage.emptyBucket(creds(), bucket);
		await storage.revokeKey(creds(), bucket, 'FAKEGONE');
		expect(buckets.size).toBe(0);
	});

	it("count what they hold from Lightsail's latest daily metrics", async () => {
		await storage.createBucket(creds(), bucket);
		expect(await storage.usage(creds(), bucket)).toEqual({ objects: 0, bytes: 0 });
		metrics = {
			BucketSizeBytes: [
				{ average: 100, timestamp: 1 },
				{ average: 2048.4, timestamp: 2 }
			],
			NumberOfObjects: [{ average: 3, timestamp: 2 }]
		};
		expect(await storage.usage(creds(), bucket)).toEqual({ objects: 3, bytes: 2048 });
		await expect(storage.usage(creds(), { ...bucket, name: 'tl-none' })).rejects.toThrow(
			'There is no bucket tl-none'
		);
	});
});

// a real account: TRAMLINE_LIGHTSAIL_KEY_ID and TRAMLINE_LIGHTSAIL_SECRET, with the bucket statements
describe.skipIf(!process.env.TRAMLINE_LIGHTSAIL_BUCKETS)('Lightsail buckets against AWS', () => {
	it('pass the storage conformance suite', { timeout: 10 * 60_000 }, async () => {
		const steps = await storageConformance(lightsailAdapter(), {
			credentials: {
				accessKeyId: process.env.TRAMLINE_LIGHTSAIL_KEY_ID!,
				secretAccessKey: process.env.TRAMLINE_LIGHTSAIL_SECRET!
			},
			region: process.env.TRAMLINE_LIGHTSAIL_REGION ?? 'us-east-1'
		});
		expect(steps).toContain('revokeKey');
	});
});
