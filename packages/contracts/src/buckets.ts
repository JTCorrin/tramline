import { z } from 'zod';
import { EntityId } from './ids';

/**
 * Buckets: S3-compatible object storage, added to a project like a database.
 * A bucket lives on a provider's object storage (through a compute account
 * whose adapter can make buckets) or is self-hosted: Garage, run as an
 * ordinary service on a node, its data on a volume. Each environment has a
 * bucket of its own.
 */

/** What every service that references a bucket gets, all the same. */
export const BUCKET_VARIABLES = [
	'S3_ENDPOINT',
	'S3_BUCKET',
	'S3_REGION',
	'S3_FORCE_PATH_STYLE'
] as const;

/**
 * A key of its own for each service that references these: two services
 * referencing `${{Bucket.S3_ACCESS_KEY_ID}}` get different keys.
 */
export const BUCKET_KEY_VARIABLES = ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;
export type BucketKeyVariable = (typeof BUCKET_KEY_VARIABLES)[number];

/**
 * Whom a provider's keys can be limited to: one service's key reaches only
 * its bucket (`service`), every service shares one key per bucket (`bucket`),
 * or keys reach every bucket on the account (`account`).
 */
export const KEY_SCOPES = ['service', 'bucket', 'account'] as const;
export const KeyScope = z.enum(KEY_SCOPES);
export type KeyScope = z.infer<typeof KeyScope>;

/** Where a new bucket lives: a compute account's object storage, in a region. Absent: self-hosted. */
export const BucketStorage = z
	.object({
		accountId: EntityId,
		region: z.string().trim().min(1).max(64)
	})
	.strict();
export type BucketStorage = z.infer<typeof BucketStorage>;

/** An S3 bucket name: 3–63 lowercase letters, digits and dashes, starting and ending with a letter or digit. */
export const BUCKET_NAME = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);

export const BucketKeyInfo = z.object({
	/** The service the key is for. */
	service: z.string(),
	/**
	 * `pending`: being made (or, self-hosted, loaded into Garage); `active`:
	 * in use; `revoking`: no deployment uses it any more; `failed`: see `error`.
	 */
	status: z.enum(['pending', 'active', 'revoking', 'failed']),
	error: z.string().nullable(),
	createdAt: z.iso.datetime()
});
export type BucketKeyInfo = z.infer<typeof BucketKeyInfo>;

/** A bucket service in one environment, as its panel shows it. Never carries a secret. */
export const BucketInfo = z.object({
	serviceId: z.string(),
	environmentId: z.string(),
	/** The bucket's name at its provider (or in Garage). */
	name: z.string(),
	location: z.discriminatedUnion('kind', [
		z.object({ kind: z.literal('self-hosted') }),
		z.object({
			kind: z.literal('account'),
			accountId: z.string(),
			/** null once the account is gone. */
			accountName: z.string().nullable(),
			adapter: z.string(),
			region: z.string()
		})
	]),
	keyScope: KeyScope,
	/**
	 * `not-deployed`: the environment hasn't deployed it yet; `creating`: on its
	 * way (self-hosted: until Garage answers); `ready`; `failed`: see `error`;
	 * `deleting`: its service or environment was deleted.
	 */
	status: z.enum(['not-deployed', 'creating', 'ready', 'failed', 'deleting']),
	error: z.string().nullable(),
	endpoint: z.string(),
	region: z.string(),
	/** null until it's been counted. */
	objects: z.number().int().nonnegative().nullable(),
	bytes: z.number().int().nonnegative().nullable(),
	usageAt: z.iso.datetime().nullable(),
	/**
	 * The provider encrypts what's stored. False for a self-hosted bucket:
	 * Garage doesn't, so its data is as encrypted as its node's disk.
	 */
	encryptedAtRest: z.boolean(),
	keys: z.array(BucketKeyInfo)
});
export type BucketInfo = z.infer<typeof BucketInfo>;
