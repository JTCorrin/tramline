import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { StoragePrices } from '@tramline/adapter-sdk';
import { adapterAccount } from './nodes';
import { timestamps } from './projects';
import { service } from './services';

/**
 * Where a bucket service's buckets live, for good: a compute account's object
 * storage, in a region. No row: self-hosted, a Garage service on a node.
 */
export const bucketStorage = sqliteTable('bucket_storage', {
	serviceId: text('service_id')
		.primaryKey()
		.references(() => service.id, { onDelete: 'cascade' }),
	/** Removing the account is refused while it holds buckets. */
	accountId: text('account_id')
		.notNull()
		.references(() => adapterAccount.id),
	region: text('region').notNull()
});

/**
 * A bucket service's bucket in one environment. It outlives its service and
 * environment (`deleting`) until it's gone at its provider, so it has no
 * foreign keys to them.
 */
export const bucket = sqliteTable(
	'bucket',
	{
		id: text('id').primaryKey(),
		serviceId: text('service_id').notNull(),
		environmentId: text('environment_id').notNull(),
		/** Its S3 name: at its provider, or in Garage. */
		name: text('name').notNull().unique(),
		/** null: self-hosted. */
		accountId: text('account_id'),
		region: text('region').notNull(),
		status: text('status', { enum: ['creating', 'ready', 'failed', 'deleting'] }).notNull(),
		error: text('error'),
		objects: integer('objects'),
		bytes: integer('bytes'),
		usageAt: integer('usage_at', { mode: 'timestamp_ms' }),
		/** What the provider charges for it, from its adapter's price table; null: self-hosted, or not known. */
		prices: text('prices', { mode: 'json' }).$type<StoragePrices>(),
		pricesAt: integer('prices_at', { mode: 'timestamp_ms' }),
		...timestamps
	},
	(table) => [uniqueIndex('bucket_instance_uidx').on(table.serviceId, table.environmentId)]
);

/**
 * One service's key to a bucket. Self-hosted keys are made here and loaded
 * into Garage by the agent; provider keys are made by the provider. The
 * secret is encrypted.
 */
export const bucketKey = sqliteTable(
	'bucket_key',
	{
		id: text('id').primaryKey(),
		bucketId: text('bucket_id')
			.notNull()
			.references(() => bucket.id, { onDelete: 'cascade' }),
		/** The service the key is for; no foreign key, so a deleted service's key is still revoked. */
		serviceId: text('service_id').notNull(),
		/** null until the provider made it. */
		accessKeyId: text('access_key_id'),
		/** Encrypted; null until the provider made it. */
		secretKey: text('secret_key'),
		/** The provider's ID for it, which revoking it takes. */
		providerKeyId: text('provider_key_id'),
		status: text('status', { enum: ['pending', 'active', 'revoking', 'failed'] }).notNull(),
		error: text('error'),
		/** Failed provider calls so far, for backing off. */
		attempts: integer('attempts').notNull().default(0),
		retryAt: integer('retry_at', { mode: 'timestamp_ms' }),
		...timestamps
	},
	(table) => [
		index('bucket_key_bucket_idx').on(table.bucketId),
		index('bucket_key_service_idx').on(table.serviceId)
	]
);
