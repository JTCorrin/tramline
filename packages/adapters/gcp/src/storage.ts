import {
	AdapterError,
	mapConcurrent,
	type Region,
	type StorageBucket,
	type StorageCapability,
	type StorageKey
} from '@tramline/adapter-sdk';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { GoogleError, IAM, MONITORING, STORAGE, type GcpClient } from './client';
import { gcsPrices } from './storage-prices';

/**
 * Cloud Storage buckets, and a key per service: a service account of its
 * own, with no role in the project, given Storage Object Admin on its one
 * bucket only, and an HMAC key (Cloud Storage's S3-compatible key) for it.
 *
 * Buckets have uniform bucket-level access (no object ACLs) and public
 * access prevention enforced, so nothing in them can be made public. Google
 * encrypts everything it stores. Usage lists the bucket for up to 10,000
 * objects, and past that reads Cloud Monitoring's daily figures.
 */

/** Tramline's bucket names start with this. */
export const BUCKET_PREFIX = 'tl-';
/** Listing stops after this many pages (of 1,000 objects); Cloud Monitoring counts bigger buckets. */
export const LIST_PAGES = 10;
/** The role each key's service account gets on its bucket. */
export const KEY_ROLE = 'roles/storage.objectAdmin';

type Policy = {
	etag?: string;
	bindings?: { role: string; members: string[]; condition?: unknown }[];
};

const gone = (error: unknown) => error instanceof GoogleError && error.status === 404;

function checkName(bucket: StorageBucket) {
	if (!bucket.name.startsWith(BUCKET_PREFIX)) {
		throw new AdapterError(
			`${bucket.name} isn't one of Tramline's buckets (they start with ${BUCKET_PREFIX}), so it was left alone`
		);
	}
}

/**
 * A key's service account ID: `tl-` and a hash of the bucket and the key's
 * name, since IDs are at most 30 characters. The same every time, so a retry
 * finds the account an earlier attempt made.
 */
export function accountId(bucket: string, name: string) {
	return `tl-${createHash('sha256').update(`${bucket}\n${name}`).digest('hex').slice(0, 24)}`;
}

const email = (api: GcpClient, id: string) => `${id}@${api.project}.iam.gserviceaccount.com`;
const bucketUrl = (name: string) => `${STORAGE}b/${encodeURIComponent(name)}`;

export interface GcpStorageOptions<Creds> {
	client: (creds: Creds) => GcpClient;
	listRegions: (creds: Creds) => Promise<Region[]>;
	now: () => Date;
	/** How long a new service account may take to be usable in a bucket's policy. */
	settleMs?: number;
	pollMs?: number;
}

export function gcpStorage<Creds>(options: GcpStorageOptions<Creds>): StorageCapability<Creds> {
	/** Changes a bucket's IAM policy, trying again if someone else changed it in between. */
	async function changePolicy(api: GcpClient, bucket: string, change: (policy: Policy) => Policy) {
		for (let attempt = 0; ; attempt++) {
			const policy = await api.storageCall<Policy>('GET', `${bucketUrl(bucket)}/iam`);
			try {
				await api.storageCall('PUT', `${bucketUrl(bucket)}/iam`, change(policy));
				return;
			} catch (error) {
				// 412: the etag moved on
				if (!(error instanceof GoogleError && error.status === 412) || attempt >= 3) throw error;
			}
		}
	}

	/** The HMAC keys of a service account. */
	async function hmacKeys(api: GcpClient, account: string) {
		const found = await api.storageCall<{ items?: { accessId: string; state: string }[] }>(
			'GET',
			`${STORAGE}projects/${encodeURIComponent(api.project)}/hmacKeys?serviceAccountEmail=${encodeURIComponent(account)}&showDeletedKeys=false`
		);
		return found.items ?? [];
	}

	/** Deletes an HMAC key, which has to be made inactive first. */
	async function deleteHmac(api: GcpClient, key: { accessId: string; state: string }) {
		const url = `${STORAGE}projects/${encodeURIComponent(api.project)}/hmacKeys/${encodeURIComponent(key.accessId)}`;
		try {
			if (key.state === 'ACTIVE') await api.storageCall('PUT', url, { state: 'INACTIVE' });
			await api.storageCall('DELETE', url);
		} catch (error) {
			if (!gone(error)) throw error;
		}
	}

	return {
		keyScope: 'service',
		encryptedAtRest: true,
		listRegions: options.listRegions,
		endpoint: () => 'https://storage.googleapis.com',

		async createBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			const settings = {
				iamConfiguration: {
					uniformBucketLevelAccess: { enabled: true },
					publicAccessPrevention: 'enforced'
				},
				labels: { tramline: 'bucket' }
			};
			try {
				await api.storageCall('POST', `${STORAGE}b?project=${encodeURIComponent(api.project)}`, {
					name: bucket.name,
					location: bucket.region,
					...settings
				});
			} catch (error) {
				if (!(error instanceof GoogleError && error.status === 409)) throw error;
				// it exists: ours from an earlier attempt, or someone else's
				try {
					await api.storageCall('PATCH', bucketUrl(bucket.name), settings);
				} catch (patch) {
					if (patch instanceof GoogleError && (patch.status === 403 || patch.status === 404)) {
						throw new AdapterError(
							`Someone else already has a bucket named ${bucket.name}; Cloud Storage names are global`
						);
					}
					throw patch;
				}
			}
		},

		async emptyBucket(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			// each round deletes up to 1,000 objects; a huge bucket finishes on a later run
			for (let round = 0; round < 1_000; round++) {
				let listing: { items?: { name: string; generation: string }[] };
				try {
					listing = await api.storageCall(
						'GET',
						`${bucketUrl(bucket.name)}/o?versions=true&maxResults=1000&fields=${encodeURIComponent('items(name,generation),nextPageToken')}`
					);
				} catch (error) {
					if (gone(error)) return;
					throw error;
				}
				const objects = listing.items ?? [];
				if (!objects.length) return;
				await mapConcurrent(objects, 10, async (o) => {
					try {
						await api.storageCall(
							'DELETE',
							`${bucketUrl(bucket.name)}/o/${encodeURIComponent(o.name)}?generation=${encodeURIComponent(o.generation)}`
						);
					} catch (error) {
						if (!gone(error)) throw error;
					}
				});
			}
			throw new AdapterError(
				`${bucket.name} still has objects; Tramline will carry on emptying it`
			);
		},

		async deleteBucket(creds, bucket) {
			checkName(bucket);
			try {
				await options.client(creds).storageCall('DELETE', bucketUrl(bucket.name));
			} catch (error) {
				if (!gone(error)) throw error;
			}
		},

		async issueKey(creds, bucket, name): Promise<StorageKey> {
			checkName(bucket);
			const api = options.client(creds);
			const id = accountId(bucket.name, name);
			const account = email(api, id);
			try {
				await api.storageCall(
					'POST',
					`${IAM}projects/${encodeURIComponent(api.project)}/serviceAccounts`,
					{
						accountId: id,
						serviceAccount: {
							displayName: `Tramline bucket key`,
							description: `${name} on ${bucket.name}`.slice(0, 256)
						}
					}
				);
			} catch (error) {
				// made by an earlier attempt that didn't finish
				if (!(error instanceof GoogleError && error.status === 409)) throw error;
			}
			// a new account can take a few seconds to be known to Cloud Storage's IAM
			const member = `serviceAccount:${account}`;
			const until = Date.now() + (options.settleMs ?? 60_000);
			for (;;) {
				try {
					await changePolicy(api, bucket.name, (policy) => {
						const bindings = (policy.bindings ?? []).map((b) => ({ ...b }));
						const binding = bindings.find((b) => b.role === KEY_ROLE && !b.condition);
						if (binding?.members.includes(member)) return policy;
						if (binding) binding.members = [...binding.members, member];
						else bindings.push({ role: KEY_ROLE, members: [member] });
						return { ...policy, bindings };
					});
					break;
				} catch (error) {
					const unknown =
						error instanceof GoogleError &&
						error.status === 400 &&
						/does not exist|not found/i.test(error.message);
					if (!unknown || Date.now() >= until) throw error;
					await sleep(options.pollMs ?? 2_000);
				}
			}
			// keys left by an attempt that didn't finish: their secrets are lost
			for (const old of await hmacKeys(api, account)) await deleteHmac(api, old);
			const made = await api.storageCall<{ metadata?: { accessId?: string }; secret?: string }>(
				'POST',
				`${STORAGE}projects/${encodeURIComponent(api.project)}/hmacKeys?serviceAccountEmail=${encodeURIComponent(account)}`
			);
			if (!made.metadata?.accessId || !made.secret) {
				throw new AdapterError(`Google Cloud didn't return the new key for ${account}`);
			}
			return { id: account, accessKeyId: made.metadata.accessId, secretAccessKey: made.secret };
		},

		async revokeKey(creds, bucket, keyId) {
			checkName(bucket);
			const api = options.client(creds);
			if (
				!/^tl-[0-9a-f]{24}@/.test(keyId) ||
				!keyId.endsWith(`@${api.project}.iam.gserviceaccount.com`)
			) {
				throw new AdapterError(`${keyId} isn't a key Tramline made for ${bucket.name}`);
			}
			for (const key of await hmacKeys(api, keyId)) await deleteHmac(api, key);
			const member = `serviceAccount:${keyId}`;
			try {
				await changePolicy(api, bucket.name, (policy) => ({
					...policy,
					bindings: (policy.bindings ?? [])
						.map((b) => ({ ...b, members: b.members.filter((m) => m !== member) }))
						.filter((b) => b.members.length)
				}));
			} catch (error) {
				if (!gone(error)) throw error;
			}
			try {
				await api.storageCall(
					'DELETE',
					`${IAM}projects/${encodeURIComponent(api.project)}/serviceAccounts/${encodeURIComponent(keyId)}`
				);
			} catch (error) {
				if (!gone(error)) throw error;
			}
		},

		prices: async (region) => gcsPrices(region),

		async usage(creds, bucket) {
			checkName(bucket);
			const api = options.client(creds);
			let objects = 0;
			let bytes = 0;
			let token: string | undefined;
			for (let page = 0; page < LIST_PAGES; page++) {
				const listing: { items?: { size?: string }[]; nextPageToken?: string } =
					await api.storageCall(
						'GET',
						`${bucketUrl(bucket.name)}/o?maxResults=1000&fields=${encodeURIComponent('items(size),nextPageToken')}${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`
					);
				for (const item of listing.items ?? []) {
					objects++;
					bytes += Number(item.size ?? 0);
				}
				token = listing.nextPageToken;
				if (!token) return { objects, bytes };
			}
			// too many to list every time: Cloud Monitoring's daily figures, at least what was listed
			const metric = async (type: string) => {
				const now = options.now();
				const query = new URLSearchParams({
					filter: `metric.type="storage.googleapis.com/storage/${type}" AND resource.labels.bucket_name="${bucket.name}"`,
					'interval.startTime': new Date(now.getTime() - 3 * 86_400_000).toISOString(),
					'interval.endTime': now.toISOString()
				});
				const found = await api.storageCall<{
					timeSeries?: { points?: { value?: { int64Value?: string; doubleValue?: number } }[] }[];
				}>('GET', `${MONITORING}projects/${encodeURIComponent(api.project)}/timeSeries?${query}`);
				// points come newest first; a bucket's storage classes are series of their own
				return (found.timeSeries ?? []).reduce((sum, series) => {
					const value = series.points?.[0]?.value;
					return sum + Number(value?.int64Value ?? value?.doubleValue ?? 0);
				}, 0);
			};
			try {
				objects = Math.max(objects, Math.round(await metric('object_count')));
				bytes = Math.max(bytes, Math.round(await metric('total_bytes')));
			} catch {
				// no Monitoring Viewer role: what was listed is a lower bound
			}
			return { objects, bytes };
		}
	};
}
