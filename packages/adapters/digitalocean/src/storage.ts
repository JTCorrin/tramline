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
import { DigitalOceanError, type DigitalOceanClient } from './client';
import { SPACES_PRICES } from './storage-prices';

/**
 * Spaces buckets, and a key per service: a Spaces access key made through
 * DigitalOcean's API with one grant, read and write on its one bucket.
 *
 * Buckets themselves are made, emptied, counted and deleted over Spaces' S3
 * API, with the account's own Spaces key (DigitalOcean's API has no bucket
 * calls). They're private; Spaces encrypts what it stores. Spaces has no
 * bucket metrics API, so usage lists the bucket, up to 50,000 objects.
 */

/** Tramline's bucket names start with this. */
export const BUCKET_PREFIX = 'tl-';
/** Listing stops after this many pages (of 1,000 objects); past that, usage is a lower bound. */
export const LIST_PAGES = 50;
/**
 * The regions with Spaces. DigitalOcean's regions list doesn't say which
 * have it, so this is DigitalOcean's published list.
 */
export const SPACES_REGIONS: Record<string, string> = {
	ams3: 'Amsterdam',
	atl1: 'Atlanta',
	blr1: 'Bangalore',
	fra1: 'Frankfurt',
	lon1: 'London',
	nyc3: 'New York',
	sfo2: 'San Francisco',
	sfo3: 'San Francisco',
	sgp1: 'Singapore',
	syd1: 'Sydney',
	tor1: 'Toronto'
};
/** What Spaces costs before the first byte, shown where a bucket is placed. */
export const SPACES_NOTE =
	'DigitalOcean bills Spaces as a subscription from the first bucket: at least $5 a month, which includes 250 GiB stored across all buckets and 1 TiB out.';

interface SpacesKey {
	name: string;
	access_key: string;
	secret_key?: string;
	grants?: { bucket: string; permission: string }[];
}

function checkName(bucket: StorageBucket) {
	if (!bucket.name.startsWith(BUCKET_PREFIX)) {
		throw new AdapterError(
			`${bucket.name} isn't one of Tramline's buckets (they start with ${BUCKET_PREFIX}), so it was left alone`
		);
	}
	if (!(bucket.region in SPACES_REGIONS)) {
		throw new AdapterError(`Spaces isn't offered in ${bucket.region}`);
	}
}

/** A key's name: the bucket's name, then the key's name. */
export function keyName(bucket: string, name: string) {
	return `${bucket}-${name.replace(/^tramline-/, '')}`.replace(/[^\w.-]/g, '-').slice(0, 64);
}

const gone = (error: unknown) => error instanceof DigitalOceanError && error.status === 404;

export interface SpacesOptions<Creds> {
	client: (creds: Creds) => DigitalOceanClient;
	/** The account's own Spaces key, for bucket calls; undefined when it has none. */
	spacesKey: (creds: Creds) => { accessKeyId: string; secretAccessKey: string } | undefined;
	fetch?: typeof fetch;
	now?: () => Date;
}

export function spacesStorage<Creds>(options: SpacesOptions<Creds>): StorageCapability<Creds> {
	/** One S3 request to a bucket, with the account's Spaces key. */
	const sender = (creds: Creds, bucket: StorageBucket) => {
		const key = options.spacesKey(creds);
		if (!key) {
			throw new AdapterError(
				'Buckets on DigitalOcean need the account’s Spaces access key: edit the account and add one (see docs/adapters/digitalocean.md)'
			);
		}
		return (method: string, query = '', body = '') =>
			s3Request({
				key,
				host: `${bucket.name}.${bucket.region}.digitaloceanspaces.com`,
				region: bucket.region,
				method,
				query,
				body,
				headers: method === 'PUT' && (!query || query === '?acl') ? { 'x-amz-acl': 'private' } : {},
				fetch: options.fetch,
				now: options.now?.(),
				service: 'Spaces'
			});
	};

	/** Deletes every key with a name, left by an attempt that didn't finish. */
	async function deleteNamed(api: DigitalOceanClient, name: string) {
		const keys = await api.list<SpacesKey>('spaces/keys', 'keys');
		for (const key of keys.filter((k) => k.name === name)) {
			try {
				await api.call('DELETE', `spaces/keys/${encodeURIComponent(key.access_key)}`);
			} catch (error) {
				if (!gone(error)) throw error;
			}
		}
	}

	return {
		keyScope: 'service',
		encryptedAtRest: true,
		note: SPACES_NOTE,
		async listRegions() {
			return Object.entries(SPACES_REGIONS)
				.map(([id, place]) => ({ id, name: `${id} (${place})` }))
				.sort((a, b) => a.id.localeCompare(b.id));
		},
		endpoint: (region) => `https://${region}.digitaloceanspaces.com`,

		async createBucket(creds, bucket) {
			checkName(bucket);
			const send = sender(creds, bucket);
			try {
				await send('PUT');
			} catch (error) {
				const code = s3Code(error);
				if (code !== 'BucketAlreadyExists' && code !== 'BucketAlreadyOwnedByYou') throw error;
				// Spaces says the same for ours and someone else's: ours answers our key
				try {
					await send('GET', '?acl');
				} catch {
					throw new AdapterError(
						`Someone else already has a Spaces bucket named ${bucket.name} in ${bucket.region}`
					);
				}
			}
			// private whether it was just made or made before
			await send('PUT', '?acl');
		},

		async emptyBucket(creds, bucket) {
			checkName(bucket);
			await emptyS3Bucket(sender(creds, bucket), bucket.name, 'Spaces');
		},

		async deleteBucket(creds, bucket) {
			checkName(bucket);
			await deleteS3Bucket(sender(creds, bucket));
		},

		async issueKey(creds, bucket, name): Promise<StorageKey> {
			checkName(bucket);
			const api = options.client(creds);
			const named = keyName(bucket.name, name);
			// a key from an attempt that didn't finish: its secret is lost
			await deleteNamed(api, named);
			const { key } = await api.call<{ key: SpacesKey }>('POST', 'spaces/keys', {
				name: named,
				grants: [{ bucket: bucket.name, permission: 'readwrite' }]
			});
			if (!key?.access_key || !key.secret_key) {
				throw new AdapterError(`DigitalOcean didn't return the new key ${named}`);
			}
			return { id: key.access_key, accessKeyId: key.access_key, secretAccessKey: key.secret_key };
		},

		async revokeKey(creds, bucket, keyId) {
			checkName(bucket);
			const api = options.client(creds);
			let key: SpacesKey;
			try {
				({ key } = await api.get<{ key: SpacesKey }>(`spaces/keys/${encodeURIComponent(keyId)}`));
			} catch (error) {
				if (gone(error)) return;
				throw error;
			}
			// only a key Tramline made: one grant, on this bucket
			const grants = key.grants ?? [];
			if (grants.length !== 1 || grants[0]!.bucket !== bucket.name) {
				throw new AdapterError(`${keyId} isn't a key Tramline made for ${bucket.name}`);
			}
			try {
				await api.call('DELETE', `spaces/keys/${encodeURIComponent(keyId)}`);
			} catch (error) {
				if (!gone(error)) throw error;
			}
		},

		prices: async () => SPACES_PRICES,

		async usage(creds, bucket) {
			checkName(bucket);
			const { objects, bytes } = await listS3Usage(sender(creds, bucket), LIST_PAGES);
			return { objects, bytes };
		}
	};
}
