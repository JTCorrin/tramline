import { storageConformance } from '@tramline/adapter-sdk';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { STORAGE_SCOPE } from './client';
import { gcpAdapter, type GcpCredentials } from './index';
import { accountId, KEY_ROLE, LIST_PAGES } from './storage';

/**
 * A fake Google Cloud for buckets: the token endpoint (checking the JWT's
 * signature and that storage calls ask for their own scope), Cloud Storage's
 * buckets, objects, bucket IAM policies and HMAC keys, IAM's service
 * accounts, Cloud Monitoring's bucket figures, and Compute's regions. A new
 * service account is unknown to bucket policies for `settling` tries.
 */

const PROJECT = 'acme-lab';
const EMAIL = `tramline@${PROJECT}.iam.gserviceaccount.com`;
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const creds = (): GcpCredentials =>
	({
		serviceAccountKey: JSON.stringify({
			type: 'service_account',
			project_id: PROJECT,
			client_email: EMAIL,
			private_key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
			token_uri: 'https://oauth2.googleapis.com/token'
		}),
		network: 'default',
		image: 'x',
		diskGb: 20,
		openMeshPort: true
	}) as GcpCredentials;

interface Bucket {
	location: string;
	settings: Record<string, unknown>;
	objects: Map<string, number[]>;
	policy: { etag: string; bindings: { role: string; members: string[] }[] };
}

let buckets: Map<string, Bucket>;
let accounts: Set<string>;
let hmac: Map<string, { account: string; state: string }>;
let calls: string[];
let settling: number;
let conflicts: number;
let monitoring: Record<string, number> | null;
let deny: RegExp | null;
let seq: number;

beforeEach(() => {
	buckets = new Map([
		[
			'tl-taken',
			{ location: 'us', settings: {}, objects: new Map(), policy: { etag: 'e0', bindings: [] } }
		]
	]);
	accounts = new Set();
	hmac = new Map();
	calls = [];
	settling = 0;
	conflicts = 0;
	monitoring = null;
	deny = null;
	seq = 0;
});

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const error = (status: number, message: string) =>
	json({ error: { code: status, message, errors: [{ reason: 'x', message }] } }, status);

function token(init: RequestInit) {
	const assertion = new URLSearchParams(String(init.body)).get('assertion')!;
	const [header, claims, signature] = assertion.split('.');
	const valid = createVerify('RSA-SHA256')
		.update(`${header}.${claims}`)
		.verify(keys.publicKey, signature!, 'base64url');
	const payload = JSON.parse(Buffer.from(claims!, 'base64url').toString()) as { scope: string };
	if (!valid) return json({ error: 'invalid_grant' }, 400);
	return json({ access_token: `token:${payload.scope}`, expires_in: 3599 });
}

const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
	const url = new URL(String(input));
	const method = init.method ?? 'GET';
	if (url.hostname === 'oauth2.googleapis.com') return token(init);
	const auth = new Headers(init.headers).get('authorization');
	const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
	const path = decodeURIComponent(url.pathname);
	calls.push(`${method} ${url.hostname.split('.')[0]} ${path}`);
	if (url.hostname === 'compute.googleapis.com') {
		return json({
			items: [
				{ name: 'europe-west1', status: 'UP' },
				{ name: 'us-central1', status: 'UP' }
			]
		});
	}
	expect(auth).toBe(`Bearer token:${STORAGE_SCOPE}`);
	if (deny?.test(`${method} ${path}`)) return error(403, `Permission denied on ${path}`);

	if (url.hostname === 'iam.googleapis.com') {
		const created = path.match(/^\/v1\/projects\/([^/]+)\/serviceAccounts$/);
		if (created && method === 'POST') {
			expect(created[1]).toBe(PROJECT);
			const account = `${body.accountId}@${PROJECT}.iam.gserviceaccount.com`;
			if (accounts.has(account)) return error(409, 'Service account already exists');
			accounts.add(account);
			settling = Math.max(settling, 0);
			return json({ email: account });
		}
		const one = path.match(/^\/v1\/projects\/[^/]+\/serviceAccounts\/(.+)$/);
		if (one && method === 'DELETE') {
			if (!accounts.delete(one[1]!)) return error(404, 'Not found');
			return json({});
		}
	}

	if (url.hostname === 'monitoring.googleapis.com') {
		const type = url.searchParams.get('filter')!.match(/storage\/([a-z_]+)"/)![1]!;
		const value = monitoring?.[type];
		return json(
			value === undefined
				? {}
				: {
						timeSeries: [
							{
								points: [
									{ value: { int64Value: String(value - 1) } },
									{ value: { int64Value: '1' } }
								]
							},
							{ points: [{ value: { int64Value: '1' } }] }
						]
					}
		);
	}

	// Cloud Storage
	if (path === '/storage/v1/b' && method === 'POST') {
		expect(url.searchParams.get('project')).toBe(PROJECT);
		const name = body.name as string;
		if (buckets.has(name))
			return error(
				409,
				'Your previous request to create the named bucket succeeded and you already own it.'
			);
		buckets.set(name, {
			location: body.location as string,
			settings: { iamConfiguration: body.iamConfiguration, labels: body.labels },
			objects: new Map(),
			policy: {
				etag: 'e0',
				bindings: [{ role: 'roles/storage.legacyBucketOwner', members: ['projectOwner:acme-lab'] }]
			}
		});
		return json({ name });
	}
	const hmacs = path.match(/^\/storage\/v1\/projects\/([^/]+)\/hmacKeys(?:\/(.+))?$/);
	if (hmacs) {
		expect(hmacs[1]).toBe(PROJECT);
		const account = url.searchParams.get('serviceAccountEmail');
		if (!hmacs[2] && method === 'GET') {
			return json({
				items: [...hmac]
					.filter(([, k]) => k.account === account)
					.map(([accessId, k]) => ({ accessId, state: k.state }))
			});
		}
		if (!hmacs[2] && method === 'POST') {
			if (!accounts.has(account!)) return error(404, 'Service account not found');
			const accessId = `GOOG1E${String(++seq).padStart(10, '0')}`;
			hmac.set(accessId, { account: account!, state: 'ACTIVE' });
			return json({ metadata: { accessId, state: 'ACTIVE' }, secret: `secret-${seq}` });
		}
		const key = hmac.get(hmacs[2]!);
		if (!key) return error(404, 'Not found');
		if (method === 'PUT') {
			key.state = body.state as string;
			return json({});
		}
		if (method === 'DELETE') {
			if (key.state === 'ACTIVE') return error(400, 'Cannot delete keys in ACTIVE state.');
			hmac.delete(hmacs[2]!);
			return json({});
		}
	}
	const b = path.match(/^\/storage\/v1\/b\/([^/]+)(\/iam|\/o(?:\/(.+))?)?$/);
	if (b) {
		const name = b[1]!;
		const found = buckets.get(name);
		if (!found) return error(404, 'The specified bucket does not exist.');
		if (name === 'tl-taken') return error(403, 'does not have storage.buckets.update access');
		if (b[2] === '/iam') {
			if (method === 'GET') return json(found.policy);
			if (conflicts > 0) {
				conflicts--;
				found.policy.etag = `e${++seq}`;
				return error(412, 'Precondition Failed');
			}
			const next = body as Bucket['policy'];
			if (next.etag !== found.policy.etag) return error(412, 'Precondition Failed');
			for (const binding of next.bindings) {
				for (const member of binding.members) {
					const account = member.replace(/^serviceAccount:/, '');
					if (member.startsWith('serviceAccount:') && !accounts.has(account)) {
						return error(400, `Service account ${account} does not exist.`);
					}
					if (member.startsWith('serviceAccount:') && settling > 0) {
						settling--;
						return error(400, `Service account ${account} does not exist.`);
					}
				}
			}
			found.policy = { etag: `e${++seq}`, bindings: next.bindings };
			return json(found.policy);
		}
		if (b[2]?.startsWith('/o')) {
			if (b[3] && method === 'DELETE') {
				const sizes = found.objects.get(b[3]);
				const generation = Number(url.searchParams.get('generation'));
				if (!sizes || sizes[generation] === undefined) return error(404, 'No such object');
				sizes.splice(generation, 1);
				if (!sizes.length) found.objects.delete(b[3]);
				return new Response(null, { status: 204 });
			}
			const versions = url.searchParams.get('versions') === 'true';
			const all = [...found.objects].sort(([x], [y]) => x.localeCompare(y));
			const from = Number(url.searchParams.get('pageToken') ?? 0);
			const items = all
				.slice(from, from + 1000)
				.flatMap(([key, sizes]) =>
					versions
						? sizes
								.map((size, i) => ({ name: key, generation: String(i), size: String(size) }))
								.reverse()
						: [{ name: key, size: String(sizes.at(-1)) }]
				);
			return json({
				items,
				...(from + 1000 < all.length ? { nextPageToken: String(from + 1000) } : {})
			});
		}
		if (method === 'PATCH') {
			Object.assign(found.settings, body);
			return json({});
		}
		if (method === 'DELETE') {
			if (found.objects.size) return error(409, 'The bucket you tried to delete is not empty.');
			buckets.delete(name);
			return new Response(null, { status: 204 });
		}
	}
	throw new Error(`unexpected ${method} ${url.href}`);
}) as typeof fetch;

const adapter = () => gcpAdapter({ fetch: fakeFetch, keyPollMs: 1 });
const storage = () => adapter().storage!;
const bucket = { name: 'tl-01abcdefgh-01ijklmnop', region: 'europe-west1' };
const memberOf = (name: string) =>
	`serviceAccount:${accountId(bucket.name, name)}@${PROJECT}.iam.gserviceaccount.com`;

describe('Google Cloud buckets', () => {
	it('passes the storage conformance suite, leaving nothing behind', async () => {
		const steps = await storageConformance(adapter(), {
			credentials: creds(),
			region: 'europe-west1'
		});
		expect(steps).toContain('revokeKey');
		expect([...buckets.keys()]).toEqual(['tl-taken']);
		expect(accounts.size).toBe(0);
		expect(hmac.size).toBe(0);
	});

	it('makes a private bucket whose objects can never be made public', async () => {
		const s = storage();
		expect(s.keyScope).toBe('service');
		expect(s.encryptedAtRest).toBe(true);
		expect(s.endpoint('europe-west1')).toBe('https://storage.googleapis.com');
		expect((await s.listRegions(creds())).map((r) => r.id)).toEqual([
			'europe-west1',
			'us-central1'
		]);
		await s.createBucket(creds(), bucket);
		// again: it exists, so its settings are put back
		await s.createBucket(creds(), bucket);
		const made = buckets.get(bucket.name)!;
		expect(made.location).toBe('europe-west1');
		expect(made.settings).toEqual({
			iamConfiguration: {
				uniformBucketLevelAccess: { enabled: true },
				publicAccessPrevention: 'enforced'
			},
			labels: { tramline: 'bucket' }
		});
		expect(calls.filter((c) => c.startsWith('PATCH'))).toHaveLength(1);
	});

	it("refuses names that aren't Tramline's, and a name someone else has", async () => {
		const s = storage();
		await expect(s.createBucket(creds(), { name: 'theirs', region: 'us' })).rejects.toThrow(
			"theirs isn't one of Tramline's buckets"
		);
		await expect(s.createBucket(creds(), { name: 'tl-taken', region: 'us' })).rejects.toThrow(
			'Someone else already has a bucket named tl-taken'
		);
	});

	it('gives each key a service account of its own, with a role on its one bucket only', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		settling = 2;
		const key = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		const id = accountId(bucket.name, 'tramline-svc_01xyz');
		expect(id).toMatch(/^tl-[0-9a-f]{24}$/);
		expect(id.length).toBeLessThanOrEqual(30);
		expect(key).toEqual({
			id: `${id}@${PROJECT}.iam.gserviceaccount.com`,
			accessKeyId: expect.stringMatching(/^GOOG1E\d{10}$/),
			secretAccessKey: expect.stringMatching(/^secret-\d+$/)
		});
		expect(hmac.get(key.accessKeyId)).toEqual({ account: key.id, state: 'ACTIVE' });
		expect(settling).toBe(0);
		expect(buckets.get(bucket.name)!.policy.bindings).toEqual([
			{ role: 'roles/storage.legacyBucketOwner', members: ['projectOwner:acme-lab'] },
			{ role: KEY_ROLE, members: [memberOf('tramline-svc_01xyz')] }
		]);
		// no project-wide role: nothing but the bucket's policy names it
		expect(calls.some((c) => c.includes('setIamPolicy'))).toBe(false);

		await s.issueKey(creds(), bucket, 'tramline-svc_02xyz');
		expect(buckets.get(bucket.name)!.policy.bindings[1]!.members).toEqual([
			memberOf('tramline-svc_01xyz'),
			memberOf('tramline-svc_02xyz')
		]);
	});

	it('picks up after an attempt that lost its key, and when the policy changed underneath', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const first = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		conflicts = 1;
		const again = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		expect([...hmac.keys()]).toEqual([again.accessKeyId]);
		expect(first.id).toBe(again.id);
		expect(buckets.get(bucket.name)!.policy.bindings[1]!.members).toEqual([
			memberOf('tramline-svc_01xyz')
		]);
	});

	it('gives up on a service account that never appears, and says what IAM refused', async () => {
		const s = gcpAdapter({ fetch: fakeFetch, keyPollMs: 1, keySettleMs: 5 }).storage!;
		await s.createBucket(creds(), bucket);
		settling = 1_000_000;
		await expect(s.issueKey(creds(), bucket, 'tramline-svc_01xyz')).rejects.toThrow(
			/does not exist/
		);
		settling = 0;
		deny = /serviceAccounts$/;
		await expect(s.issueKey(creds(), bucket, 'tramline-svc_02xyz')).rejects.toThrow(
			'Give the service account the bucket roles in docs/adapters/gcp.md'
		);
	});

	it('revokes a key: its HMAC keys, its role on the bucket, then the account', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const key = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		await s.revokeKey(creds(), bucket, key.id);
		await s.revokeKey(creds(), bucket, key.id);
		expect(hmac.size).toBe(0);
		expect(accounts.size).toBe(0);
		expect(buckets.get(bucket.name)!.policy.bindings).toEqual([
			{ role: 'roles/storage.legacyBucketOwner', members: ['projectOwner:acme-lab'] }
		]);
		await expect(s.revokeKey(creds(), bucket, EMAIL)).rejects.toThrow(
			`${EMAIL} isn't a key Tramline made for ${bucket.name}`
		);
		// its bucket gone already
		const other = await s.issueKey(creds(), bucket, 'tramline-svc_02xyz');
		buckets.delete(bucket.name);
		await s.revokeKey(creds(), bucket, other.id);
		expect(accounts.size).toBe(0);
	});

	it('empties every generation, then deletes the bucket', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const objects = buckets.get(bucket.name)!.objects;
		objects.set('a.txt', [1, 2]);
		objects.set('dir/b c.txt', [3]);
		await expect(s.deleteBucket(creds(), bucket)).rejects.toThrow(/not empty/);
		await s.emptyBucket(creds(), bucket);
		expect(objects.size).toBe(0);
		await s.deleteBucket(creds(), bucket);
		await s.deleteBucket(creds(), bucket);
		await s.emptyBucket(creds(), bucket);
		expect(buckets.has(bucket.name)).toBe(false);
	});

	it('counts a small bucket by listing it, and a big one from Cloud Monitoring', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const objects = buckets.get(bucket.name)!.objects;
		objects.set('a', [10]);
		objects.set('b', [5, 20]);
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 2, bytes: 30 });

		objects.clear();
		for (let i = 0; i < LIST_PAGES * 1000 + 1; i++) objects.set(`k${i}`, [1]);
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 10_000, bytes: 10_000 });
		// the newest point of each storage class's series, added up
		monitoring = { object_count: 50_000, total_bytes: 123_456_789 };
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 50_000, bytes: 123_456_789 });
		deny = /timeSeries/;
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 10_000, bytes: 10_000 });
	});
});

// a real project: TRAMLINE_GCP_KEY_FILE and TRAMLINE_GCP_REGION, with the bucket roles
describe.skipIf(!process.env.TRAMLINE_GCP_KEY_FILE)('Google Cloud buckets against Google', () => {
	it('passes the storage conformance suite', { timeout: 5 * 60_000 }, async () => {
		const { readFileSync } = await import('node:fs');
		const steps = await storageConformance(gcpAdapter(), {
			credentials: {
				...creds(),
				serviceAccountKey: readFileSync(process.env.TRAMLINE_GCP_KEY_FILE!, 'utf8')
			},
			region: process.env.TRAMLINE_GCP_REGION ?? 'us-central1'
		});
		expect(steps).toContain('emptyBucket and deleteBucket');
	});
});
