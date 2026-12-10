import {
	AdapterError,
	type Region,
	type StorageBucket,
	type StorageCapability,
	type StorageKey
} from '@tramline/adapter-sdk';
import { setTimeout as sleep } from 'node:timers/promises';
import { AwsError, type AccessKey, type AwsClient } from './client';
import { at, text, type XmlNode } from './xml';

/**
 * S3 buckets, and a key per service: an IAM user of its own, under the
 * `/tramline/` path, with an inline policy that reaches its one bucket and
 * a permissions boundary that reaches only Tramline's buckets (`tl-*`). The
 * boundary is a managed policy the account's owner makes once (see
 * docs/adapters/aws.md); the adapter's own policy only lets it create users
 * that carry it, so a leaked adapter key can't make anything stronger.
 *
 * Buckets are private: Block Public Access on, objects owned by the bucket
 * owner (ACLs off), and encrypted at rest with S3-managed keys (SSE-S3).
 * Usage lists the bucket for up to 10,000 objects, and past that reads
 * CloudWatch's daily storage metrics, so a big bucket costs two cheap
 * requests a count, not hundreds of LISTs.
 */

/** Every user Tramline makes is under this IAM path. */
export const USER_PATH = '/tramline/';
/** The managed policy every key's user must carry as its permissions boundary. */
export const BOUNDARY_POLICY = 'TramlineBucketKeyBoundary';
/** Tramline's bucket names start with this; the boundary and the adapter's policy only reach those. */
export const BUCKET_PREFIX = 'tl-';
/** Listing stops after this many pages (of 1,000 objects); CloudWatch counts bigger buckets. */
export const LIST_PAGES = 10;

const IAM = 'https://iam.amazonaws.com/';
const IAM_VERSION = '2010-05-08';
const STS = 'https://sts.amazonaws.com/';
const STS_VERSION = '2011-06-15';
const CLOUDWATCH_VERSION = '2010-08-01';
/** IAM and STS are global; they're signed for us-east-1. */
const GLOBAL_REGION = 'us-east-1';

const xmlEscape = (value: string) =>
	value.replace(
		/[<>&'"]/g,
		(c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!
	);

/** The `<member>`s of a list at a path, as IAM writes lists. */
const members = (node: XmlNode | undefined, ...names: string[]) =>
	at(node, ...names)?.children.filter((c) => c.name === 'member') ?? [];

/** A child element's exact text, untrimmed: S3 object keys can start or end with spaces. */
const raw = (node: XmlNode, name: string) => node.children.find((c) => c.name === name)?.text;

const code = (error: unknown) => (error instanceof AwsError ? error.code : null);

/** The IAM user of a bucket's key: the bucket's name, then the key's name. */
export function userName(bucket: string, name: string) {
	return `${bucket}-${name.replace(/^tramline-/, '')}`.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);
}

/** The inline policy of a key's user: read and write that one bucket, nothing else. */
export function keyPolicy(bucket: string) {
	return JSON.stringify({
		Version: '2012-10-17',
		Statement: [
			{
				Effect: 'Allow',
				Action: ['s3:ListBucket', 's3:GetBucketLocation', 's3:ListBucketMultipartUploads'],
				Resource: `arn:aws:s3:::${bucket}`
			},
			{
				Effect: 'Allow',
				Action: [
					's3:GetObject',
					's3:PutObject',
					's3:DeleteObject',
					's3:AbortMultipartUpload',
					's3:ListMultipartUploadParts'
				],
				Resource: `arn:aws:s3:::${bucket}/*`
			}
		]
	});
}

function checkName(bucket: StorageBucket) {
	if (!bucket.name.startsWith(BUCKET_PREFIX)) {
		throw new AdapterError(
			`${bucket.name} isn't one of Tramline's buckets (they start with ${BUCKET_PREFIX}), so it was left alone`
		);
	}
}

export interface AwsStorageOptions<Creds> {
	client: (creds: Creds) => AwsClient;
	/** A client for a key the adapter just made, to check it works. */
	clientFor: (key: AccessKey) => AwsClient;
	listRegions: (creds: Creds) => Promise<Region[]>;
	now: () => Date;
	/** How long a new key may take to work before `issueKey` gives up waiting (IAM is eventually consistent). */
	settleMs?: number;
	pollMs?: number;
}

export function awsStorage<Creds>(options: AwsStorageOptions<Creds>): StorageCapability<Creds> {
	const accounts = new Map<string, string>();

	/** The account the adapter's key belongs to, for the boundary's ARN. */
	async function accountId(api: AwsClient, creds: Creds) {
		const cacheKey = (creds as { accessKeyId?: string }).accessKeyId ?? '';
		const known = accounts.get(cacheKey);
		if (known) return known;
		const found = await api.query(STS, GLOBAL_REGION, 'sts', STS_VERSION, 'GetCallerIdentity');
		const id = text(found, 'GetCallerIdentityResult', 'Account');
		if (!id) throw new AdapterError('AWS didn’t say which account the key belongs to');
		accounts.set(cacheKey, id);
		return id;
	}

	const iam = (api: AwsClient, action: string, params: Record<string, string> = {}) =>
		api.query(IAM, GLOBAL_REGION, 'iam', IAM_VERSION, action, params);

	/** Runs an IAM call that may find its target gone already. */
	async function unlessGone(call: Promise<unknown>) {
		try {
			await call;
		} catch (error) {
			if (code(error) !== 'NoSuchEntity') throw error;
		}
	}

	/** Waits until a new key works, so the service it's for doesn't start with a key AWS doesn't know yet. */
	async function settle(key: { accessKeyId: string; secretAccessKey: string }) {
		const probe = options.clientFor(key);
		const until = Date.now() + (options.settleMs ?? 30_000);
		for (;;) {
			try {
				await probe.query(STS, GLOBAL_REGION, 'sts', STS_VERSION, 'GetCallerIdentity');
				return;
			} catch (error) {
				if (code(error) !== 'InvalidClientTokenId' || Date.now() >= until) return;
				await sleep(options.pollMs ?? 2_000);
			}
		}
	}

	return {
		keyScope: 'service',
		encryptedAtRest: true,
		listRegions: options.listRegions,
		endpoint: (region) => `https://s3.${region}.amazonaws.com`,

		async createBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			const s3 = (query: string, body: string) =>
				api.s3('PUT', bucket.name, bucket.region, query, body);
			try {
				await s3(
					'',
					bucket.region === 'us-east-1'
						? ''
						: `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${bucket.region}</LocationConstraint></CreateBucketConfiguration>`
				);
			} catch (error) {
				if (code(error) === 'BucketAlreadyExists') {
					throw new AdapterError(
						`Another AWS account already has a bucket named ${bucket.name}; S3 names are global`
					);
				}
				if (code(error) !== 'BucketAlreadyOwnedByYou') throw error;
			}
			await s3(
				'?publicAccessBlock',
				'<PublicAccessBlockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>'
			);
			await s3(
				'?ownershipControls',
				'<OwnershipControls xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ObjectOwnership>BucketOwnerEnforced</ObjectOwnership></Rule></OwnershipControls>'
			);
			await s3(
				'?encryption',
				'<ServerSideEncryptionConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>'
			);
			await s3(
				'?tagging',
				'<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet><Tag><Key>tramline</Key><Value>bucket</Value></Tag></TagSet></Tagging>'
			);
		},

		async emptyBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			// each round deletes up to 1,000 versions; a huge bucket finishes on a later run
			for (let round = 0; round < 1_000; round++) {
				let listing: XmlNode | null;
				try {
					listing = await api.s3('GET', bucket.name, bucket.region, '?versions&max-keys=1000');
				} catch (error) {
					if (code(error) === 'NoSuchBucket') return;
					throw error;
				}
				const objects = (listing?.children ?? [])
					.filter((c) => c.name === 'Version' || c.name === 'DeleteMarker')
					.map((c) => ({ key: raw(c, 'Key') ?? '', version: text(c, 'VersionId') }));
				if (!objects.length) return;
				const body = `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${objects
					.map(
						(o) =>
							`<Object><Key>${xmlEscape(o.key)}</Key>${o.version ? `<VersionId>${xmlEscape(o.version)}</VersionId>` : ''}</Object>`
					)
					.join('')}</Delete>`;
				const result = await api.s3('POST', bucket.name, bucket.region, '?delete', body);
				const failed = (result?.children ?? []).find((c) => c.name === 'Error');
				if (failed) {
					throw new AdapterError(
						`S3 couldn't delete ${raw(failed, 'Key')} from ${bucket.name}: ${text(failed, 'Message') ?? text(failed, 'Code')}`
					);
				}
			}
			throw new AdapterError(
				`${bucket.name} still has objects; Tramline will carry on emptying it`
			);
		},

		async deleteBucket(creds, bucket) {
			checkName(bucket);
			try {
				await options.client(creds).s3('DELETE', bucket.name, bucket.region);
			} catch (error) {
				if (code(error) !== 'NoSuchBucket') throw error;
			}
		},

		async issueKey(creds, bucket, name): Promise<StorageKey> {
			checkName(bucket);
			const api = options.client(creds);
			const user = userName(bucket.name, name);
			const boundary = `arn:aws:iam::${await accountId(api, creds)}:policy/${BOUNDARY_POLICY}`;
			try {
				await iam(api, 'CreateUser', {
					Path: USER_PATH,
					UserName: user,
					PermissionsBoundary: boundary,
					'Tags.member.1.Key': 'tramline',
					'Tags.member.1.Value': 'bucket-key'
				});
			} catch (error) {
				// made by an earlier attempt that didn't finish
				if (code(error) !== 'EntityAlreadyExists') {
					if (code(error) === 'AccessDenied' || code(error) === 'NoSuchEntity') {
						throw new AdapterError(
							`AWS refused to make the key's user: ${error instanceof Error ? error.message : String(error)} Check that the policy ${BOUNDARY_POLICY} exists and the key's policy matches docs/adapters/aws.md.`
						);
					}
					throw error;
				}
			}
			await iam(api, 'PutUserPolicy', {
				UserName: user,
				PolicyName: 'bucket',
				PolicyDocument: keyPolicy(bucket.name)
			});
			// keys left by an attempt that didn't finish: their secrets are lost
			const old = await iam(api, 'ListAccessKeys', { UserName: user });
			for (const key of members(old, 'ListAccessKeysResult', 'AccessKeyMetadata')) {
				await unlessGone(
					iam(api, 'DeleteAccessKey', { UserName: user, AccessKeyId: text(key, 'AccessKeyId')! })
				);
			}
			const made = await iam(api, 'CreateAccessKey', { UserName: user });
			const accessKeyId = text(made, 'CreateAccessKeyResult', 'AccessKey', 'AccessKeyId');
			const secretAccessKey = text(made, 'CreateAccessKeyResult', 'AccessKey', 'SecretAccessKey');
			if (!accessKeyId || !secretAccessKey) {
				throw new AdapterError(`AWS didn't return the new key for ${user}`);
			}
			await settle({ accessKeyId, secretAccessKey });
			return { id: user, accessKeyId, secretAccessKey };
		},

		async revokeKey(creds, bucket, keyId) {
			checkName(bucket);
			if (!keyId.startsWith(`${bucket.name}-`)) {
				throw new AdapterError(`${keyId} isn't a key Tramline made for ${bucket.name}`);
			}
			const api = options.client(creds);
			let keys: XmlNode[];
			try {
				const found = await iam(api, 'ListAccessKeys', { UserName: keyId });
				keys = members(found, 'ListAccessKeysResult', 'AccessKeyMetadata');
			} catch (error) {
				if (code(error) === 'NoSuchEntity') return;
				throw error;
			}
			for (const key of keys) {
				await unlessGone(
					iam(api, 'DeleteAccessKey', { UserName: keyId, AccessKeyId: text(key, 'AccessKeyId')! })
				);
			}
			await unlessGone(iam(api, 'DeleteUserPolicy', { UserName: keyId, PolicyName: 'bucket' }));
			await unlessGone(iam(api, 'DeleteUser', { UserName: keyId }));
		},

		async usage(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			let objects = 0;
			let bytes = 0;
			let token: string | null = null;
			for (let page = 0; page < LIST_PAGES; page++) {
				const query: string =
					'?list-type=2&max-keys=1000' +
					(token ? `&continuation-token=${encodeURIComponent(token)}` : '');
				const listing = await api.s3('GET', bucket.name, bucket.region, query);
				for (const item of (listing?.children ?? []).filter((c) => c.name === 'Contents')) {
					objects++;
					bytes += Number(text(item, 'Size') ?? 0);
				}
				token = text(listing ?? undefined, 'NextContinuationToken');
				if (text(listing ?? undefined, 'IsTruncated') !== 'true' || !token) {
					return { objects, bytes };
				}
			}
			// too many to list every time: CloudWatch's daily figures, at least what was listed
			const metric = async (name: string, storageType: string) => {
				const now = options.now();
				const found = await api.query(
					`https://monitoring.${bucket.region}.amazonaws.com/`,
					bucket.region,
					'monitoring',
					CLOUDWATCH_VERSION,
					'GetMetricStatistics',
					{
						Namespace: 'AWS/S3',
						MetricName: name,
						'Dimensions.member.1.Name': 'BucketName',
						'Dimensions.member.1.Value': bucket.name,
						'Dimensions.member.2.Name': 'StorageType',
						'Dimensions.member.2.Value': storageType,
						StartTime: new Date(now.getTime() - 3 * 86_400_000).toISOString(),
						EndTime: now.toISOString(),
						Period: '86400',
						'Statistics.member.1': 'Average'
					}
				);
				const points = members(found, 'GetMetricStatisticsResult', 'Datapoints')
					.map((p) => ({ at: text(p, 'Timestamp') ?? '', value: Number(text(p, 'Average') ?? 0) }))
					.sort((a, b) => b.at.localeCompare(a.at));
				return points[0]?.value ?? 0;
			};
			try {
				objects = Math.max(objects, Math.round(await metric('NumberOfObjects', 'AllStorageTypes')));
				bytes = Math.max(bytes, Math.round(await metric('BucketSizeBytes', 'StandardStorage')));
			} catch {
				// no cloudwatch:GetMetricStatistics: what was listed is a lower bound
			}
			return { objects, bytes };
		}
	};
}
