import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { user } from './auth';
import { node } from './nodes';
import { timestamps } from './projects';
import { deployment, environment, service, volume } from './services';

export const MOVE_STATUSES = ['copying', 'switching', 'succeeded', 'failed'] as const;
/** The source's copy of the data: kept a while after a move, then deleted (`remove`) and gone (`removed`). */
export const OLD_COPY_STATES = ['kept', 'remove', 'removed'] as const;

/**
 * A service moving from one node to another (see domain/moves.ts). A service
 * with data first has its volume copied over the mesh, while it's stopped;
 * then (as for one without) a new deployment starts on the target node.
 */
export const serviceMove = sqliteTable(
	'service_move',
	{
		id: text('id').primaryKey(),
		serviceId: text('service_id').references(() => service.id, { onDelete: 'set null' }),
		environmentId: text('environment_id').references(() => environment.id, {
			onDelete: 'set null'
		}),
		/** Names as they were, for the history once a service or node is gone. */
		serviceName: text('service_name').notNull(),
		environmentName: text('environment_name').notNull(),
		fromNodeId: text('from_node_id').references(() => node.id, { onDelete: 'set null' }),
		toNodeId: text('to_node_id').references(() => node.id, { onDelete: 'set null' }),
		fromNodeName: text('from_node_name').notNull(),
		toNodeName: text('to_node_name').notNull(),
		kind: text('kind', { enum: ['stateless', 'data'] }).notNull(),
		/** The volume being copied (`data` only). Its Docker volume has the same name on both nodes. */
		volumeId: text('volume_id').references(() => volume.id, { onDelete: 'set null' }),
		/** The Docker volume's name, kept after the volume's row is gone, for deleting copies. */
		volumeName: text('volume_name'),
		status: text('status', { enum: MOVE_STATUSES }).notNull(),
		/** The service's pin before the move, restored if it fails. */
		previousPin: text('previous_pin'),
		/** The mesh port the copy crosses (`data` only, while copying). */
		port: integer('port'),
		/** The transfer's token, encrypted with the install's secret key. */
		token: text('token'),
		sentBytes: integer('sent_bytes').notNull().default(0),
		receivedBytes: integer('received_bytes').notNull().default(0),
		totalBytes: integer('total_bytes'),
		sentSha256: text('sent_sha256'),
		receivedSha256: text('received_sha256'),
		/** The last time either end reported progress: a copy without any for long has stalled. */
		progressAt: integer('progress_at', { mode: 'timestamp_ms' }),
		/** The deployment the move started on the target node, and the one it replaced. */
		deploymentId: text('deployment_id').references(() => deployment.id, { onDelete: 'set null' }),
		sourceDeploymentId: text('source_deployment_id').references(() => deployment.id, {
			onDelete: 'set null'
		}),
		/** What happens to the source's copy of the data after a move (`data` only). */
		oldCopy: text('old_copy', { enum: OLD_COPY_STATES }),
		oldCopyUntil: integer('old_copy_until', { mode: 'timestamp_ms' }),
		/** A failed move's partial copy on the target node, deleted once it's reported gone. */
		partialCopy: text('partial_copy', { enum: OLD_COPY_STATES }),
		error: text('error'),
		createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
		finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
		...timestamps
	},
	(table) => [
		index('service_move_service_idx').on(table.serviceId, table.environmentId),
		index('service_move_from_idx').on(table.fromNodeId),
		index('service_move_to_idx').on(table.toNodeId),
		index('service_move_status_idx').on(table.status)
	]
);
