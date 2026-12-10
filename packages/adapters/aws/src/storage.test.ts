import { storageConformance } from '@tramline/adapter-sdk';
import { createHash, createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { awsAdapter, type AwsCredentials } from './index';
import { BOUNDARY_POLICY, keyPolicy, LIST_PAGES, USER_PATH, userName } from './storage';

/**
 * A fake S3, IAM, STS and CloudWatch, checking every request's SigV4
 * signature (worked out here on its own, query string included). S3 keeps
 * buckets with their settings and objects; IAM keeps users with their path,
 * boundary, inline policy and keys. A key IAM just made is unknown to STS
 * for `settling` probes, as IAM's eventual consistency does.
 */

const KEY = 'AKIAIOSFODNN7EXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const ACCOUNT = '123456789012';
const NOW = new Date('2026-12-10T12:00:00Z');

const creds = (): AwsCredentials => ({
	accessKeyId: KEY,
	secretAccessKey: SECRET,
	diskGb: 20,
	openMeshPort: true
});

interface Bucket {
	region: string;
	settings: Record<string, string>;
	/** key → versions' sizes */
	objects: Map<string, number[]>;
}
interface User {
	path: string;
	boundary: string | null;
	policies: Record<string, string>;
	keys: string[];
}

let buckets: Map<string, Bucket>;
let users: Map<string, User>;
let secrets: Map<string, string>;
let calls: string[];
let denied: Set<string>;
let settling: number;
let metrics: Record<string, number> | null;
let deleteError: string | null;
let seq: number;

beforeEach(() => {
	buckets = new Map([
		['someone-elses', { region: 'us-east-1', settings: {}, objects: new Map() }],
		['tl-taken', { region: 'us-east-1', settings: {}, objects: new Map() }]
	]);
	users = new Map();
	secrets = new Map([[KEY, SECRET]]);
	calls = [];
	denied = new Set();
	settling = 0;
	metrics = null;
	deleteError = null;
	seq = 0;
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) =>
	createHmac('sha256', key).update(value).digest();
const encode = (value: string) =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);

/** Checks a request's signature; returns the access key it was signed with, or null if it's wrong. */
function verify(url: URL, init: RequestInit, service: string, region: string) {
	const headers = new Headers(init.headers);
	const auth = headers.get('authorization') ?? '';
	const [, keyId, day, signedRegion, signedService] =
		auth.match(/Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request/) ?? [];
	expect(day).toBe('20261210');
	expect(signedRegion).toBe(region);
	expect(signedService).toBe(service);
	const secret = secrets.get(keyId!);
	if (!secret) return null;
	const signed = auth.match(/SignedHeaders=([^,]+)/)![1]!.split(';');
	expect(signed).toContain('host');
	const query = [...url.searchParams]
		.map(([k, v]) => `${encode(k)}=${encode(v)}`)
		.sort()
		.join('&');
	const body = String(init.body ?? '');
	const canonical = [
		init.method ?? 'GET',
		url.pathname,
		query,
		...signed.map((name) => `${name}:${name === 'host' ? url.host : headers.get(name)}`),
		'',
		signed.join(';'),
		sha256(body)
	].join('\n');
	const stamp = headers.get('x-amz-date')!;
	const scope = `${day}/${region}/${service}/aws4_request`;
	const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day!), region), service), 'aws4_request');
	const expected = createHmac('sha256', key)
		.update(['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n'))
		.digest('hex');
	return auth.split('Signature=')[1] === expected ? keyId! : null;
}

const xml = (body: string, status = 200) =>
	new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
		status,
		headers: { 'content-type': 'text/xml' }
	});
const queryError = (status: number, code: string, message: string) =>
	xml(
		`<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error></ErrorResponse>`,
		status
	);
const s3Error = (status: number, code: string, message = code) =>
	xml(`<Error><Code>${code}</Code><Message>${message}</Message></Error>`, status);
const ok = (action: string, inner = '') =>
	xml(
		`<${action}Response xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><${action}Result>${inner}</${action}Result></${action}Response>`
	);

function handleIam(action: string, p: URLSearchParams): Response {
	const name = p.get('UserName')!;
	const user = users.get(name);
	const gone = () => queryError(404, 'NoSuchEntity', `The user with name ${name} cannot be found.`);
	switch (action) {
		case 'CreateUser':
			if (user)
				return queryError(409, 'EntityAlreadyExists', `User with name ${name} already exists.`);
			users.set(name, {
				path: p.get('Path')!,
				boundary: p.get('PermissionsBoundary'),
				policies: {},
				keys: []
			});
			return ok(action, `<User><UserName>${name}</UserName></User>`);
		case 'PutUserPolicy':
			if (!user) return gone();
			user.policies[p.get('PolicyName')!] = p.get('PolicyDocument')!;
			return ok(action);
		case 'ListAccessKeys':
			if (!user) return gone();
			return ok(
				action,
				`<AccessKeyMetadata>${user.keys.map((k) => `<member><AccessKeyId>${k}</AccessKeyId></member>`).join('')}</AccessKeyMetadata>`
			);
		case 'CreateAccessKey': {
			if (!user) return gone();
			const id = `AKIAKEY${String(++seq).padStart(6, '0')}EXAMPLE`;
			const secret = `example-secret-${seq}`;
			user.keys.push(id);
			secrets.set(id, secret);
			return ok(
				action,
				`<AccessKey><UserName>${name}</UserName><AccessKeyId>${id}</AccessKeyId><SecretAccessKey>${secret}</SecretAccessKey></AccessKey>`
			);
		}
		case 'DeleteAccessKey':
			if (!user) return gone();
			user.keys = user.keys.filter((k) => k !== p.get('AccessKeyId'));
			secrets.delete(p.get('AccessKeyId')!);
			return ok(action);
		case 'DeleteUserPolicy':
			if (!user || !user.policies[p.get('PolicyName')!]) {
				return queryError(404, 'NoSuchEntity', 'The policy cannot be found.');
			}
			delete user.policies[p.get('PolicyName')!];
			return ok(action);
		case 'DeleteUser':
			if (!user) return gone();
			if (user.keys.length || Object.keys(user.policies).length) {
				return queryError(
					409,
					'DeleteConflict',
					'Cannot delete entity, must delete policies first.'
				);
			}
			users.delete(name);
			return ok(action);
	}
	throw new Error(`unexpected IAM ${action}`);
}

function handleS3(url: URL, init: RequestInit, name: string): Response {
	const method = init.method ?? 'GET';
	const sub = url.search.slice(1).split('&')[0]!.split('=')[0]!;
	const found = buckets.get(name);
	const body = String(init.body ?? '');
	if (body) {
		expect(new Headers(init.headers).get('content-md5')).toBe(
			createHash('md5').update(body).digest('base64')
		);
	}
	calls.push(`s3 ${method} ${name}${url.search}`);
	if (method === 'PUT' && !sub) {
		if (found) {
			return name === 'tl-taken'
				? s3Error(409, 'BucketAlreadyExists')
				: s3Error(409, 'BucketAlreadyOwnedByYou');
		}
		const region = body.match(/<LocationConstraint>([^<]+)</)?.[1] ?? 'us-east-1';
		expect(region).toBe(url.hostname.split('.')[2]);
		buckets.set(name, { region, settings: {}, objects: new Map() });
		return new Response(null);
	}
	if (!found) return s3Error(404, 'NoSuchBucket');
	if (method === 'PUT') {
		found.settings[sub] = body;
		return new Response(null);
	}
	if (method === 'DELETE') {
		if (found.objects.size) return s3Error(409, 'BucketNotEmpty');
		buckets.delete(name);
		return new Response(null, { status: 204 });
	}
	if (method === 'GET' && sub === 'versions') {
		const versions = [...found.objects]
			.slice(0, 1000)
			.flatMap(([key, sizes]) =>
				sizes.map(
					(size, i) =>
						`<Version><Key>${key.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</Key><VersionId>v${i}</VersionId><Size>${size}</Size></Version>`
				)
			);
		return xml(`<ListVersionsResult>${versions.join('')}</ListVersionsResult>`);
	}
	if (method === 'POST' && sub === 'delete') {
		if (deleteError) {
			return xml(
				`<DeleteResult><Error><Key>${deleteError}</Key><Code>AccessDenied</Code><Message>Access Denied</Message></Error></DeleteResult>`
			);
		}
		for (const [, key] of body.matchAll(/<Key>([^<]*)<\/Key>/g)) {
			found.objects.delete(
				key!
					.replace(/&lt;/g, '<')
					.replace(/&gt;/g, '>')
					.replace(/&apos;/g, "'")
					.replace(/&quot;/g, '"')
					.replace(/&amp;/g, '&')
			);
		}
		return xml('<DeleteResult></DeleteResult>');
	}
	if (method === 'GET' && url.searchParams.get('list-type') === '2') {
		const all = [...found.objects].sort(([a], [b]) => a.localeCompare(b));
		const from = Number(url.searchParams.get('continuation-token') ?? 0);
		const page = all.slice(from, from + 1000);
		const more = from + 1000 < all.length;
		return xml(
			`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 1000}</NextContinuationToken>` : ''}${page.map(([key, sizes]) => `<Contents><Key>${key}</Key><Size>${sizes.at(-1)}</Size></Contents>`).join('')}</ListBucketResult>`
		);
	}
	throw new Error(`unexpected S3 ${method} ${url.search}`);
}

const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
	const url = new URL(String(input));
	const host = url.hostname;
	const s3 = host.match(/^([a-z0-9.-]+)\.s3\.([a-z0-9-]+)\.amazonaws\.com$/);
	const service = s3
		? 's3'
		: host === 'iam.amazonaws.com'
			? 'iam'
			: host === 'sts.amazonaws.com'
				? 'sts'
				: host.startsWith('monitoring.')
					? 'monitoring'
					: 'ec2';
	const region =
		s3?.[2] ?? (service === 'monitoring' || service === 'ec2' ? host.split('.')[1]! : 'us-east-1');
	const keyId = verify(url, init, service, region);
	if (s3) {
		if (!keyId) return s3Error(403, 'InvalidAccessKeyId');
		return handleS3(url, init, s3[1]!);
	}
	const params = new URLSearchParams(String(init.body));
	const action = params.get('Action')!;
	if (!keyId) {
		return queryError(
			403,
			'InvalidClientTokenId',
			'The security token included in the request is invalid.'
		);
	}
	calls.push(`${service} ${action}${params.get('UserName') ? ` ${params.get('UserName')}` : ''}`);
	if (denied.has(action)) {
		return queryError(
			403,
			'AccessDenied',
			`User is not authorized to perform: ${service}:${action}`
		);
	}
	if (service === 'sts') {
		if (keyId !== KEY && settling > 0) {
			settling--;
			return queryError(
				403,
				'InvalidClientTokenId',
				'The security token included in the request is invalid.'
			);
		}
		return xml(
			`<GetCallerIdentityResponse><GetCallerIdentityResult><Account>${ACCOUNT}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`
		);
	}
	if (service === 'iam') return handleIam(action, params);
	if (service === 'monitoring') {
		const value = metrics?.[params.get('MetricName')!];
		return xml(
			`<GetMetricStatisticsResponse><GetMetricStatisticsResult><Datapoints>${
				value === undefined
					? ''
					: `<member><Timestamp>2026-12-08T00:00:00Z</Timestamp><Average>1</Average></member><member><Timestamp>2026-12-09T00:00:00Z</Timestamp><Average>${value}</Average></member>`
			}</Datapoints></GetMetricStatisticsResult></GetMetricStatisticsResponse>`
		);
	}
	// EC2, for listRegions
	return xml(
		`<DescribeRegionsResponse><regionInfo><item><regionName>us-east-1</regionName></item><item><regionName>eu-west-1</regionName></item></regionInfo></DescribeRegionsResponse>`
	);
}) as typeof fetch;

const adapter = () => awsAdapter({ fetch: fakeFetch, now: () => NOW, keyPollMs: 1 });
const storage = () => adapter().storage!;
const bucket = { name: 'tl-01abcdefgh-01ijklmnop', region: 'eu-west-1' };

describe('AWS buckets', () => {
	it('passes the storage conformance suite, leaving nothing behind', async () => {
		const steps = await storageConformance(adapter(), {
			credentials: creds(),
			region: 'eu-west-1'
		});
		expect(steps).toContain('revokeKey');
		expect([...buckets.keys()]).toEqual(['someone-elses', 'tl-taken']);
		expect(users.size).toBe(0);
	});

	it('makes a private, encrypted bucket that only its owner holds objects in', async () => {
		const s = storage();
		expect(s.keyScope).toBe('service');
		expect(s.encryptedAtRest).toBe(true);
		expect(s.endpoint('eu-west-1')).toBe('https://s3.eu-west-1.amazonaws.com');
		expect(await s.listRegions(creds())).toEqual([
			{ id: 'eu-west-1', name: 'eu-west-1 (Ireland)' },
			{ id: 'us-east-1', name: 'us-east-1 (N. Virginia)' }
		]);
		await s.createBucket(creds(), bucket);
		await s.createBucket(creds(), bucket);
		const made = buckets.get(bucket.name)!;
		expect(made.region).toBe('eu-west-1');
		expect(made.settings.publicAccessBlock).toContain(
			'<BlockPublicPolicy>true</BlockPublicPolicy>'
		);
		expect(made.settings.publicAccessBlock).toContain(
			'<RestrictPublicBuckets>true</RestrictPublicBuckets>'
		);
		expect(made.settings.ownershipControls).toContain('BucketOwnerEnforced');
		expect(made.settings.encryption).toContain('<SSEAlgorithm>AES256</SSEAlgorithm>');
		expect(made.settings.tagging).toContain('<Key>tramline</Key>');
		// us-east-1 takes no location
		await s.createBucket(creds(), { name: 'tl-east', region: 'us-east-1' });
		expect(buckets.get('tl-east')!.region).toBe('us-east-1');
	});

	it("refuses names that aren't Tramline's, and a name another account has", async () => {
		const s = storage();
		for (const call of [
			() => s.createBucket(creds(), { name: 'someone-elses', region: 'us-east-1' }),
			() => s.emptyBucket(creds(), { name: 'someone-elses', region: 'us-east-1' }),
			() => s.deleteBucket(creds(), { name: 'someone-elses', region: 'us-east-1' }),
			() => s.usage(creds(), { name: 'someone-elses', region: 'us-east-1' })
		]) {
			await expect(call()).rejects.toThrow("someone-elses isn't one of Tramline's buckets");
		}
		await expect(
			s.createBucket(creds(), { name: 'tl-taken', region: 'us-east-1' })
		).rejects.toThrow('Another AWS account already has a bucket named tl-taken');
		expect(buckets.get('someone-elses')).toBeDefined();
	});

	it('gives each key a user of its own, under the path, bounded, reaching one bucket', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const key = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		const user = userName(bucket.name, 'tramline-svc_01xyz');
		expect(user).toBe('tl-01abcdefgh-01ijklmnop-svc_01xyz');
		expect(key).toEqual({
			id: user,
			accessKeyId: 'AKIAKEY000001EXAMPLE',
			secretAccessKey: 'example-secret-1'
		});
		expect(users.get(user)).toEqual({
			path: USER_PATH,
			boundary: `arn:aws:iam::${ACCOUNT}:policy/${BOUNDARY_POLICY}`,
			policies: { bucket: keyPolicy(bucket.name) },
			keys: ['AKIAKEY000001EXAMPLE']
		});
		const policy = JSON.parse(keyPolicy(bucket.name)) as {
			Statement: { Resource: string }[];
		};
		expect(policy.Statement.map((s) => s.Resource)).toEqual([
			`arn:aws:s3:::${bucket.name}`,
			`arn:aws:s3:::${bucket.name}/*`
		]);
		// the account is asked once
		await s.issueKey(creds(), bucket, 'tramline-svc_02xyz');
		expect(calls.filter((c) => c === 'sts GetCallerIdentity').length).toBe(1 + 2);
	});

	it('picks up after an attempt that made the user but lost the key, and waits for a new key to work', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const first = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		settling = 2;
		const again = await adapter().storage!.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		const user = users.get(first.id)!;
		// the first key's secret was never stored: it's gone, and only the new one is left
		expect(user.keys).toEqual([again.accessKeyId]);
		expect(settling).toBe(0);
	});

	it("says what's missing when IAM refuses", async () => {
		const s = storage();
		denied.add('CreateUser');
		await expect(s.issueKey(creds(), bucket, 'tramline-svc_01xyz')).rejects.toThrow(
			`Check that the policy ${BOUNDARY_POLICY} exists`
		);
		denied.clear();
		denied.add('PutUserPolicy');
		await expect(s.issueKey(creds(), bucket, 'tramline-svc_01xyz')).rejects.toThrow(
			/AWS refused: .*iam:PutUserPolicy/
		);
	});

	it('revokes a key by deleting its user, and only its own', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const key = await s.issueKey(creds(), bucket, 'tramline-svc_01xyz');
		await s.revokeKey(creds(), bucket, key.id);
		await s.revokeKey(creds(), bucket, key.id);
		expect(users.size).toBe(0);
		expect(secrets.has(key.accessKeyId)).toBe(false);
		await expect(s.revokeKey(creds(), bucket, 'tramline')).rejects.toThrow(
			`tramline isn't a key Tramline made for ${bucket.name}`
		);
	});

	it('empties every version, odd keys included, then deletes the bucket', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const objects = buckets.get(bucket.name)!.objects;
		objects.set('a.txt', [1, 2]);
		objects.set(' spaced & <odd> ', [3]);
		await expect(s.deleteBucket(creds(), bucket)).rejects.toThrow(/BucketNotEmpty/);
		await s.emptyBucket(creds(), bucket);
		expect(objects.size).toBe(0);
		await s.deleteBucket(creds(), bucket);
		await s.deleteBucket(creds(), bucket);
		await s.emptyBucket(creds(), bucket);
		expect(buckets.has(bucket.name)).toBe(false);
	});

	it('says which object S3 refused to delete', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		buckets.get(bucket.name)!.objects.set('locked', [1]);
		deleteError = 'locked';
		await expect(s.emptyBucket(creds(), bucket)).rejects.toThrow(
			`S3 couldn't delete locked from ${bucket.name}: Access Denied`
		);
	});

	it('counts a small bucket by listing it, and a big one from CloudWatch', async () => {
		const s = storage();
		await s.createBucket(creds(), bucket);
		const objects = buckets.get(bucket.name)!.objects;
		objects.set('a', [10]);
		objects.set('b', [5, 20]);
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 2, bytes: 30 });

		objects.clear();
		for (let i = 0; i < LIST_PAGES * 1000 + 1; i++) objects.set(`k${i}`, [1]);
		// no figures yet (a new bucket): what was listed
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 10_000, bytes: 10_000 });
		metrics = { NumberOfObjects: 50_000, BucketSizeBytes: 123_456_789 };
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 50_000, bytes: 123_456_789 });
		// without the permission, still the lower bound
		denied.add('GetMetricStatistics');
		expect(await s.usage(creds(), bucket)).toEqual({ objects: 10_000, bytes: 10_000 });
		expect(calls.filter((c) => c.includes('list-type=2')).length).toBe(1 + 3 * LIST_PAGES);
	});
});

// a real account: TRAMLINE_AWS_KEY_ID, TRAMLINE_AWS_SECRET and TRAMLINE_AWS_REGION, with the bucket statements and boundary
describe.skipIf(!process.env.TRAMLINE_AWS_SECRET)('AWS buckets against AWS', () => {
	it('passes the storage conformance suite', { timeout: 5 * 60_000 }, async () => {
		const steps = await storageConformance(awsAdapter(), {
			credentials: {
				...creds(),
				accessKeyId: process.env.TRAMLINE_AWS_KEY_ID!,
				secretAccessKey: process.env.TRAMLINE_AWS_SECRET!
			},
			region: process.env.TRAMLINE_AWS_REGION ?? 'us-east-1'
		});
		expect(steps).toContain('emptyBucket and deleteBucket');
	});
});
