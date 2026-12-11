import {
	deleteS3Bucket,
	emptyS3Bucket,
	listS3Usage,
	s3Code,
	s3Request
} from '@tramline/adapter-aws/s3';
import {
	AdapterError,
	type StorageBucket,
	type StorageCapability,
	type StorageKey
} from '@tramline/adapter-sdk';
import { hetznerStoragePrices } from './storage-prices';

/**
 * Hetzner Object Storage, over its S3 API. Hetzner makes S3 keys only in its
 * console, and a key reaches every bucket in its project, so the account
 * holds one key the user pastes in, which every service using a bucket on
 * it shares (`keyScope: 'account'`): issuing returns that key, and revoking
 * is a no-op. That's why the guide asks for a Hetzner project used only by
 * Tramline. Buckets are private; Hetzner doesn't encrypt what it stores by
 * default. It has no metrics API, so usage lists the bucket.
 */

/** Tramline's bucket names start with this. */
export const BUCKET_PREFIX = 'tl-';
/** Listing stops after this many pages (of 1,000 objects); past that, usage is a lower bound. */
export const LIST_PAGES = 50;
/** Hetzner's Object Storage locations, each its own S3 endpoint. */
export const LOCATIONS: Record<string, string> = {
	fsn1: 'Falkenstein',
	hel1: 'Helsinki',
	nbg1: 'Nuremberg'
};
/** Shown where a bucket is placed. */
export const OBJECT_STORAGE_NOTE =
	"Hetzner bills Object Storage from the first bucket: €6.49 a month (excl. VAT), which includes 1 TB stored and 1 TB out. Every service using any bucket on this account shares the account's one S3 key, which reaches all of the project's buckets.";
/** The id `issueKey` gives the account's key; there's nothing at Hetzner to revoke. */
export const ACCOUNT_KEY_ID = 'account';

export interface HetznerStorageOptions<Creds> {
	/** The account's S3 key; undefined when it has none. */
	s3Key: (creds: Creds) => { accessKeyId: string; secretAccessKey: string } | undefined;
	fetch?: typeof fetch;
	now?: () => Date;
	/** US dollars per unit of a currency, for prices (see `currency.ts`). */
	toUsd?: (currency: string) => Promise<number | null>;
}

function checkName(bucket: StorageBucket) {
	if (!bucket.name.startsWith(BUCKET_PREFIX)) {
		throw new AdapterError(
			`${bucket.name} isn't one of Tramline's buckets (they start with ${BUCKET_PREFIX}), so it was left alone`
		);
	}
	if (!(bucket.region in LOCATIONS)) {
		throw new AdapterError(`Hetzner has no Object Storage in ${bucket.region}`);
	}
}

export function hetznerStorage<Creds>(
	options: HetznerStorageOptions<Creds>
): StorageCapability<Creds> {
	const keyOf = (creds: Creds) => {
		const key = options.s3Key(creds);
		if (!key) {
			throw new AdapterError(
				'Buckets on Hetzner need an S3 key: edit the account and add the S3 access key and secret key (see docs/adapters/hetzner.md)'
			);
		}
		return key;
	};
	/** One S3 request to a bucket, with the account's key. */
	const sender = (creds: Creds, bucket: StorageBucket) => {
		const key = keyOf(creds);
		return (method: string, query = '', body = '') =>
			s3Request({
				key,
				host: `${bucket.name}.${bucket.region}.your-objectstorage.com`,
				region: bucket.region,
				method,
				query,
				body,
				headers: method === 'PUT' && (!query || query === '?acl') ? { 'x-amz-acl': 'private' } : {},
				fetch: options.fetch,
				now: options.now?.(),
				service: 'Hetzner Object Storage'
			});
	};

	return {
		keyScope: 'account',
		encryptedAtRest: false,
		note: OBJECT_STORAGE_NOTE,
		async listRegions(creds) {
			// without a key no bucket can be made: say so where one is placed
			keyOf(creds);
			return Object.entries(LOCATIONS)
				.map(([id, place]) => ({ id, name: `${id} (${place})` }))
				.sort((a, b) => a.id.localeCompare(b.id));
		},
		endpoint: (region) => `https://${region}.your-objectstorage.com`,

		async createBucket(creds, bucket) {
			checkName(bucket);
			const send = sender(creds, bucket);
			try {
				await send('PUT');
			} catch (error) {
				const code = s3Code(error);
				if (code !== 'BucketAlreadyExists' && code !== 'BucketAlreadyOwnedByYou') throw error;
				// names are shared by every Hetzner customer: ours answers our key
				try {
					await send('GET', '?acl');
				} catch {
					throw new AdapterError(`Someone else already has a Hetzner bucket named ${bucket.name}`);
				}
			}
			// private whether it was just made or made before
			await send('PUT', '?acl');
		},

		async emptyBucket(creds, bucket) {
			checkName(bucket);
			await emptyS3Bucket(sender(creds, bucket), bucket.name, 'Hetzner Object Storage');
		},

		async deleteBucket(creds, bucket) {
			checkName(bucket);
			await deleteS3Bucket(sender(creds, bucket));
		},

		async issueKey(creds, bucket): Promise<StorageKey> {
			checkName(bucket);
			const key = keyOf(creds);
			return { id: ACCOUNT_KEY_ID, ...key };
		},

		async revokeKey(_creds, bucket) {
			// the account's key outlives every bucket: the user deletes it in Hetzner's console
			checkName(bucket);
		},

		prices: () => (options.toUsd ? hetznerStoragePrices(options.toUsd) : Promise.resolve(null)),

		async usage(creds, bucket) {
			checkName(bucket);
			const { objects, bytes } = await listS3Usage(sender(creds, bucket), LIST_PAGES);
			return { objects, bytes };
		}
	};
}
