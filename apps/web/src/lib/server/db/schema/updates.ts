import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { user } from './auth';
import { node } from './nodes';

/**
 * Each update of the control plane to a release, asked for on Nodes. The
 * agent Docker Compose runs next to the control plane does it, and reports
 * how it went; the latest one that hasn't finished is in its desired state.
 */
export const controlPlaneUpdate = sqliteTable('control_plane_update', {
	id: text('id').primaryKey(),
	version: text('version').notNull(),
	fromVersion: text('from_version').notNull(),
	/** The release's images, pinned by digest. */
	webImage: text('web_image').notNull(),
	agentImage: text('agent_image').notNull(),
	/** The control plane's own container, which the agent replaces. */
	container: text('container').notNull(),
	nodeId: text('node_id')
		.notNull()
		.references(() => node.id, { onDelete: 'cascade' }),
	state: text('state', { enum: ['requested', 'running', 'succeeded', 'failed'] }).notNull(),
	detail: text('detail'),
	error: text('error'),
	requestedBy: text('requested_by').references(() => user.id, { onDelete: 'set null' }),
	/** ISO times. */
	requestedAt: text('requested_at').notNull(),
	finishedAt: text('finished_at')
});
