import { emptyS3Bucket, s3Request } from '@tramline/adapter-aws/s3';
import {
	AdapterError,
	type Region,
	type StorageBucket,
	type StorageCapability,
	type StorageKey
} from '@tramline/adapter-sdk';
import { LightsailError, type ClientOptions, type LightsailClient } from './client';
import { lightsailPrices } from './storage-prices';

/**
 * Lightsail object storage: buckets on a monthly plan, each made, counted
 * and deleted through Lightsail's own API and tagged `tramline=bucket`.
 * Lightsail allows two access keys per bucket and no more, so a bucket's
 * services share one key (`keyScope: 'bucket'`): it reaches only that
 * bucket. Buckets are private, with public overrides off; Lightsail's
 * storage is S3, which encrypts what it stores.
 */

/** Tramline's bucket names start with this. */
export const BUCKET_PREFIX = 'tl-';
export const BUCKET_TAG = { key: 'tramline', value: 'bucket' };
/** The most access keys Lightsail lets a bucket have. */
export const MAX_KEYS = 2;
/** Shown where a bucket is placed. */
export const LIGHTSAIL_BUCKET_NOTE =
	"Lightsail bills each bucket by its plan: Tramline picks the cheapest (from $1 a month for 5 GB stored and 25 GB out), and storage or traffic past it is charged as overage. Lightsail allows two keys per bucket, so a bucket's services share one, which reaches that bucket only.";

interface Bucket {
	name: string;
	tags?: { key: string; value?: string }[];
	state?: { code?: string };
}
interface BucketBundle {
	bundleId: string;
	price?: number;
	isActive?: boolean;
}
interface AccessKey {
	accessKeyId: string;
	secretAccessKey?: string;
}
interface MetricData {
	metricData?: { average?: number; timestamp?: number }[];
}

function checkName(bucket: StorageBucket) {
	if (!bucket.name.startsWith(BUCKET_PREFIX)) {
		throw new AdapterError(
			`${bucket.name} isn't one of Tramline's buckets (they start with ${BUCKET_PREFIX}), so it was left alone`
		);
	}
}

const notFound = (error: unknown) =>
	error instanceof LightsailError && (error.code === 'NotFoundException' || error.status === 404);
const ours = (bucket: Bucket) =>
	!!bucket.tags?.some((t) => t.key === BUCKET_TAG.key && t.value === BUCKET_TAG.value);

export interface LightsailStorageOptions<Creds> extends Pick<ClientOptions, 'fetch' | 'now'> {
	client: (creds: Creds) => LightsailClient;
	/** The regions the account can use Lightsail in. */
	regions: (api: LightsailClient) => Promise<Region[]>;
}

export function lightsailStorage<Creds>(
	options: LightsailStorageOptions<Creds>
): StorageCapability<Creds> {
	/** The bucket, or null when there's none by that name; throws if it isn't Tramline's. */
	async function find(api: LightsailClient, bucket: StorageBucket) {
		let found: Bucket | undefined;
		try {
			({
				buckets: [found]
			} = await api.call<{ buckets: Bucket[] }>(bucket.region, 'GetBuckets', {
				bucketName: bucket.name
			}));
		} catch (error) {
			if (notFound(error)) return null;
			throw error;
		}
		if (!found) return null;
		if (!ours(found)) {
			throw new AdapterError(
				`The Lightsail bucket ${bucket.name} isn't tagged tramline=bucket, so Tramline left it alone`
			);
		}
		return found;
	}

	async function keysOf(api: LightsailClient, bucket: StorageBucket) {
		const { accessKeys } = await api.call<{ accessKeys?: AccessKey[] }>(
			bucket.region,
			'GetBucketAccessKeys',
			{ bucketName: bucket.name }
		);
		return accessKeys ?? [];
	}

	async function makeKey(api: LightsailClient, bucket: StorageBucket): Promise<StorageKey> {
		if ((await keysOf(api, bucket)).length >= MAX_KEYS) {
			throw new AdapterError(
				`${bucket.name} already has ${MAX_KEYS} access keys, Lightsail's limit. Delete one it doesn't use in the Lightsail console (Storage → ${bucket.name} → Permissions).`
			);
		}
		const { accessKey } = await api.call<{ accessKey?: AccessKey }>(
			bucket.region,
			'CreateBucketAccessKey',
			{ bucketName: bucket.name }
		);
		if (!accessKey?.accessKeyId || !accessKey.secretAccessKey) {
			throw new AdapterError(`Lightsail didn't return the new key for ${bucket.name}`);
		}
		return {
			id: accessKey.accessKeyId,
			accessKeyId: accessKey.accessKeyId,
			secretAccessKey: accessKey.secretAccessKey
		};
	}

	async function deleteKey(api: LightsailClient, bucket: StorageBucket, keyId: string) {
		try {
			await api.call(bucket.region, 'DeleteBucketAccessKey', {
				bucketName: bucket.name,
				accessKeyId: keyId
			});
		} catch (error) {
			if (!notFound(error)) throw error;
		}
	}

	/** The latest daily average of one of the bucket's metrics, or 0 before Lightsail has one. */
	async function metric(api: LightsailClient, bucket: StorageBucket, name: string, unit: string) {
		const now = options.now?.() ?? new Date();
		const end = Math.floor(now.getTime() / 1000);
		const { metricData } = await api.call<MetricData>(bucket.region, 'GetBucketMetricData', {
			bucketName: bucket.name,
			metricName: name,
			startTime: end - 3 * 86_400,
			endTime: end,
			period: 86_400,
			statistics: ['Average'],
			unit
		});
		const latest = [...(metricData ?? [])].sort(
			(a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0)
		)[0];
		return Math.round(latest?.average ?? 0);
	}

	return {
		keyScope: 'bucket',
		encryptedAtRest: true,
		note: LIGHTSAIL_BUCKET_NOTE,
		listRegions: (creds) => options.regions(options.client(creds)),
		endpoint: (region) => `https://s3.${region}.amazonaws.com`,

		async createBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			if (!(await find(api, bucket))) {
				const { bundles } = await api.call<{ bundles?: BucketBundle[] }>(
					bucket.region,
					'GetBucketBundles',
					{ includeInactive: false }
				);
				const cheapest = (bundles ?? [])
					.filter((b) => b.isActive !== false)
					.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity))[0];
				if (!cheapest)
					throw new AdapterError(`Lightsail offers no bucket plans in ${bucket.region}`);
				try {
					await api.call(bucket.region, 'CreateBucket', {
						bucketName: bucket.name,
						bundleId: cheapest.bundleId,
						tags: [BUCKET_TAG],
						enableObjectVersioning: false
					});
				} catch (error) {
					// made by an attempt that failed after Lightsail did: ours if it has our tag
					if (!(await find(api, bucket))) throw error;
				}
			}
			// private whether it was just made or made before
			await api.call(bucket.region, 'UpdateBucket', {
				bucketName: bucket.name,
				accessRules: { getObject: 'private', allowPublicOverrides: false }
			});
		},

		async emptyBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			if (!(await find(api, bucket))) return;
			// only a bucket key can reach the objects: one just for this, deleted afterwards
			const key = await makeKey(api, bucket);
			try {
				await emptyS3Bucket(
					(method, query = '', body = '') =>
						s3Request({
							key: { accessKeyId: key.accessKeyId, secretAccessKey: key.secretAccessKey },
							host: `${bucket.name}.s3.${bucket.region}.amazonaws.com`,
							region: bucket.region,
							method,
							query,
							body,
							fetch: options.fetch,
							now: options.now?.(),
							service: 'Lightsail object storage'
						}),
					bucket.name,
					'Lightsail object storage'
				);
			} finally {
				await deleteKey(api, bucket, key.id);
			}
		},

		async deleteBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			if (!(await find(api, bucket))) return;
			try {
				// forced, so a key left by a failed call doesn't keep it; it's empty by now
				await api.call(bucket.region, 'DeleteBucket', {
					bucketName: bucket.name,
					forceDelete: true
				});
			} catch (error) {
				if (!notFound(error)) throw error;
			}
		},

		async issueKey(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			if (!(await find(api, bucket))) throw new AdapterError(`There is no bucket ${bucket.name}`);
			return makeKey(api, bucket);
		},

		async revokeKey(creds, bucket, keyId) {
			checkName(bucket);
			const api = options.client(creds);
			if (!(await find(api, bucket))) return;
			await deleteKey(api, bucket, keyId);
		},

		prices: async (region) => lightsailPrices(region),

		async usage(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			if (!(await find(api, bucket))) throw new AdapterError(`There is no bucket ${bucket.name}`);
			const [bytes, objects] = await Promise.all([
				metric(api, bucket, 'BucketSizeBytes', 'Bytes'),
				metric(api, bucket, 'NumberOfObjects', 'Count')
			]);
			return { objects, bytes };
		}
	};
}
