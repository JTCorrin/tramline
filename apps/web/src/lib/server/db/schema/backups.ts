import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { organization, user } from './auth';
import { bucket } from './buckets';
import { node } from './nodes';
import { timestamps } from './projects';
import { volume } from './services';

/** An organization's S3-compatible bucket for backups. The secret key is encrypted. */
export const backupStorage = sqliteTable('backup_storage', {
	organizationId: text('organization_id')
		.primaryKey()
		.references(() => organization.id, { onDelete: 'cascade' }),
	endpoint: text('endpoint').notNull(),
	region: text('region').notNull(),
	bucket: text('bucket').notNull(),
	prefix: text('prefix').notNull(),
	accessKeyId: text('access_key_id').notNull(),
	secretAccessKey: text('secret_access_key').notNull(),
	pathStyle: integer('path_style', { mode: 'boolean' }).notNull(),
	/** An install admin saved this endpoint, so Tramline may reach it on a private address. */
	allowPrivate: integer('allow_private', { mode: 'boolean' }).notNull().default(false),
	/**
	 * A bucket service's bucket on a canvas, instead of one set up by hand:
	 * then the columns above are empty, and its key is a `bucketKey` Tramline
	 * keeps (see `BACKUPS_KEY`). Deleting it is refused while it's here.
	 */
	bucketId: text('bucket_id').references(() => bucket.id, { onDelete: 'set null' }),
	...timestamps
});

const JOB_STATUSES = ['pending', 'running', 'succeeded', 'failed'] as const;

/**
 * One backup of a volume. The object in the bucket is encrypted with a
 * per-backup key, stored here wrapped with the install's secret key.
 */
export const backup = sqliteTable(
	'backup',
	{
		id: text('id').primaryKey(),
		volumeId: text('volume_id')
			.notNull()
			.references(() => volume.id, { onDelete: 'cascade' }),
		organizationId: text('organization_id')
			.notNull()
			.references(() => organization.id, { onDelete: 'cascade' }),
		kind: text('kind', { enum: ['postgres', 'mysql', 'mongo', 'volume'] }).notNull(),
		trigger: text('trigger', { enum: ['manual', 'scheduled'] }).notNull(),
		status: text('status', { enum: JOB_STATUSES }).notNull(),
		/** Where the encrypted backup lives in the organization's bucket. */
		objectKey: text('object_key').notNull(),
		/** The per-backup AES-256 key, encrypted with TRAMLINE_SECRET_KEY. */
		wrappedKey: text('wrapped_key').notNull(),
		size: integer('size'),
		error: text('error'),
		nodeId: text('node_id').references(() => node.id, { onDelete: 'set null' }),
		createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
		finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
		...timestamps
	},
	(table) => [
		index('backup_volume_idx').on(table.volumeId),
		index('backup_org_created_idx').on(table.organizationId, table.createdAt),
		index('backup_status_idx').on(table.status)
	]
);

/** Restoring a backup into its volume. */
export const restore = sqliteTable(
	'restore',
	{
		id: text('id').primaryKey(),
		backupId: text('backup_id')
			.notNull()
			.references(() => backup.id, { onDelete: 'cascade' }),
		status: text('status', { enum: JOB_STATUSES }).notNull(),
		error: text('error'),
		createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
		finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
		...timestamps
	},
	(table) => [
		index('restore_backup_idx').on(table.backupId),
		index('restore_status_idx').on(table.status)
	]
);

/** A restore drill: proof that a backup can be restored, without touching the service. */
export const drill = sqliteTable(
	'drill',
	{
		id: text('id').primaryKey(),
		backupId: text('backup_id')
			.notNull()
			.references(() => backup.id, { onDelete: 'cascade' }),
		status: text('status', { enum: JOB_STATUSES }).notNull(),
		/** What the drill found, e.g. "Loaded 2 databases with 14 tables". */
		detail: text('detail'),
		error: text('error'),
		finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
		...timestamps
	},
	(table) => [
		index('drill_backup_idx').on(table.backupId),
		index('drill_status_idx').on(table.status)
	]
);

/** Snapshots of this install's own database, and the restore drills run against them. */
export const controlPlaneBackup = sqliteTable('control_plane_backup', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	kind: text('kind', { enum: ['snapshot', 'drill'] }).notNull(),
	status: text('status', { enum: ['succeeded', 'failed'] }).notNull(),
	/** The snapshot's object key. */
	objectKey: text('object_key'),
	size: integer('size'),
	/** What a drill found, e.g. table and row counts. */
	detail: text('detail', { mode: 'json' }).$type<Record<string, unknown>>(),
	error: text('error'),
	createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
});
