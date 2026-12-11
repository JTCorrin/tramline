import { emptyS3Bucket, s3Request } from '@tramline/adapter-aws/s3';
import {
	AdapterError,
	type Region,
	type StorageBucket,
	type StorageCapability,
	type StorageKey
} from '@tramline/adapter-sdk';
import { createHash } from 'node:crypto';
import { LinodeError, type LinodeClient } from './client';
import { OBJECT_STORAGE_PRICES } from './storage-prices';

/**
 * Object Storage buckets, and a key per service: a limited access key with
 * `read_write` on its one bucket. Everything but emptying is Linode's own
 * API: buckets are made, counted and deleted with the token. Emptying needs
 * the S3 API, so it makes a short-lived limited key on the bucket, deletes
 * every object with it, and deletes the key again.
 *
 * A bucket's "region" here is its S3 endpoint's name (e.g. `us-east-1` or
 * `us-iad-10`), since a Linode region can have endpoints of several types,
 * each with its own hostname; the endpoint follows from it.
 */

/** Tramline's bucket names start with this. */
export const BUCKET_PREFIX = 'tl-';
/** What Object Storage costs before the first byte, shown where a bucket is placed. */
export const OBJECT_STORAGE_NOTE =
	'Linode bills Object Storage as a subscription from the first bucket: at least $5 a month, which includes 250 GB stored.';

interface Endpoint {
	region: string;
	endpoint_type: string;
	s3_endpoint: string | null;
}
interface Key {
	id: number;
	label: string;
	access_key: string;
	secret_key?: string;
	limited: boolean;
	bucket_access?:
		{ region?: string; cluster?: string; bucket_name: string; permissions: string }[] | null;
}

const gone = (error: unknown) => error instanceof LinodeError && error.status === 404;

/** An endpoint's name: its hostname's first label. */
const endpointName = (e: Endpoint) => e.s3_endpoint?.replace(/\.linodeobjects\.com$/, '') ?? null;

function checkName(bucket: StorageBucket) {
	if (!bucket.name.startsWith(BUCKET_PREFIX)) {
		throw new AdapterError(
			`${bucket.name} isn't one of Tramline's buckets (they start with ${BUCKET_PREFIX}), so it was left alone`
		);
	}
	if (!/^[a-z0-9-]+$/.test(bucket.region))
		throw new AdapterError(`Invalid region: ${bucket.region}`);
}

/**
 * A key's label: the bucket's name and a hash of the key's name, since
 * labels are at most 50 characters.
 */
export function keyLabel(bucket: string, name: string) {
	return `${bucket}-${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
}

export interface LinodeStorageOptions<Creds> {
	client: (creds: Creds) => LinodeClient;
	fetch?: typeof fetch;
	now?: () => Date;
}

export function linodeStorage<Creds>(
	options: LinodeStorageOptions<Creds>
): StorageCapability<Creds> {
	async function endpoints(api: LinodeClient) {
		return (await api.list<Endpoint>('object-storage/endpoints')).filter(
			(e) => endpointName(e) && /^[a-z0-9-]+$/.test(endpointName(e)!)
		);
	}

	/** The Linode region and endpoint type behind an endpoint's name. */
	async function placeOf(api: LinodeClient, bucket: StorageBucket) {
		const found = (await endpoints(api)).find((e) => endpointName(e) === bucket.region);
		if (!found) throw new AdapterError(`Linode has no Object Storage endpoint ${bucket.region}`);
		return found;
	}

	const bucketPath = (place: Endpoint, name: string) =>
		`object-storage/buckets/${encodeURIComponent(place.region)}/${encodeURIComponent(name)}`;

	/** A key reaches exactly one bucket, read and write: the only kind Tramline makes. */
	const onlyFor = (key: Key, bucket: string) =>
		key.limited && key.bucket_access?.length === 1 && key.bucket_access[0]!.bucket_name === bucket;

	/** Deletes the keys with a label that reach only this bucket, left by an attempt that didn't finish. */
	async function deleteLabelled(api: LinodeClient, label: string, bucket: string) {
		const keys = await api.list<Key>('object-storage/keys');
		for (const key of keys.filter((k) => k.label === label && onlyFor(k, bucket))) {
			await deleteKey(api, key.id);
		}
	}

	async function deleteKey(api: LinodeClient, id: number) {
		try {
			await api.call('DELETE', `object-storage/keys/${id}`);
		} catch (error) {
			if (!gone(error)) throw error;
		}
	}

	async function makeKey(api: LinodeClient, place: Endpoint, bucket: string, label: string) {
		await deleteLabelled(api, label, bucket);
		const key = await api.call<Key>('POST', 'object-storage/keys', {
			label,
			bucket_access: [{ region: place.region, bucket_name: bucket, permissions: 'read_write' }]
		});
		if (!key?.access_key || !key.secret_key) {
			throw new AdapterError(`Linode didn't return the new key ${label}`);
		}
		return key as Key & { secret_key: string };
	}

	return {
		keyScope: 'service',
		// Linode doesn't say it encrypts Object Storage at rest
		encryptedAtRest: false,
		note: OBJECT_STORAGE_NOTE,

		async listRegions(creds): Promise<Region[]> {
			return (await endpoints(options.client(creds)))
				.map((e) => ({
					id: endpointName(e)!,
					name: `${endpointName(e)} (${e.region}, ${e.endpoint_type})`
				}))
				.sort((a, b) => a.id.localeCompare(b.id));
		},
		endpoint: (region) => `https://${region}.linodeobjects.com`,

		async createBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			const place = await placeOf(api, bucket);
			try {
				await api.call('POST', 'object-storage/buckets', {
					label: bucket.name,
					region: place.region,
					endpoint_type: place.endpoint_type,
					acl: 'private',
					cors_enabled: false
				});
			} catch (error) {
				if (!(error instanceof LinodeError && error.status === 400)) throw error;
				// ours from an earlier attempt, or a name someone else has
				try {
					await api.get(bucketPath(place, bucket.name));
				} catch (missing) {
					if (gone(missing)) throw error;
					throw missing;
				}
			}
			// private whether it was just made or made before
			await api.call('PUT', `${bucketPath(place, bucket.name)}/access`, {
				acl: 'private',
				cors_enabled: false
			});
		},

		async emptyBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			const place = await placeOf(api, bucket);
			try {
				await api.get(bucketPath(place, bucket.name));
			} catch (error) {
				if (gone(error)) return;
				throw error;
			}
			// the S3 API is the only way to delete objects in bulk: a key just for this
			const key = await makeKey(api, place, bucket.name, `${bucket.name}-empty`);
			try {
				await emptyS3Bucket(
					(method, query = '', body = '') =>
						s3Request({
							key: { accessKeyId: key.access_key, secretAccessKey: key.secret_key },
							host: `${bucket.name}.${bucket.region}.linodeobjects.com`,
							region: bucket.region,
							method,
							query,
							body,
							fetch: options.fetch,
							now: options.now?.(),
							service: 'Linode Object Storage'
						}),
					bucket.name,
					'Linode Object Storage'
				);
			} finally {
				await deleteKey(api, key.id);
			}
		},

		async deleteBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			const place = await placeOf(api, bucket);
			try {
				await api.call('DELETE', bucketPath(place, bucket.name));
			} catch (error) {
				if (!gone(error)) throw error;
			}
		},

		async issueKey(creds, bucket, name): Promise<StorageKey> {
			checkName(bucket);
			const api = options.client(creds);
			const place = await placeOf(api, bucket);
			const key = await makeKey(api, place, bucket.name, keyLabel(bucket.name, name));
			return { id: String(key.id), accessKeyId: key.access_key, secretAccessKey: key.secret_key };
		},

		async revokeKey(creds, bucket, keyId) {
			checkName(bucket);
			if (!/^\d+$/.test(keyId)) throw new AdapterError(`${keyId} isn't a Linode key ID`);
			const api = options.client(creds);
			let key: Key;
			try {
				key = await api.get<Key>(`object-storage/keys/${keyId}`);
			} catch (error) {
				if (gone(error)) return;
				throw error;
			}
			if (!onlyFor(key, bucket.name)) {
				throw new AdapterError(`${keyId} isn't a key Tramline made for ${bucket.name}`);
			}
			await deleteKey(api, key.id);
		},

		prices: async () => OBJECT_STORAGE_PRICES,

		async usage(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			const place = await placeOf(api, bucket);
			// Linode keeps these up to date itself, so a big bucket costs one call
			const found = await api.get<{ objects?: number; size?: number }>(
				bucketPath(place, bucket.name)
			);
			return { objects: found.objects ?? 0, bytes: found.size ?? 0 };
		}
	};
}
