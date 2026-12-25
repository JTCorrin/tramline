import { real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { timestamps } from './projects';
import { environment, service } from './services';

/**
 * A step-by-step guide on an environment's canvas, shared by everyone in the
 * project. Its text and checks are code (`server/guides`); this is only where
 * it is, what it's about, and the steps people ticked by hand.
 */
export const canvasGuide = sqliteTable(
	'canvas_guide',
	{
		id: text('id').primaryKey(),
		environmentId: text('environment_id')
			.notNull()
			.references(() => environment.id, { onDelete: 'cascade' }),
		guide: text('guide').notNull(),
		serviceId: text('service_id').references(() => service.id, { onDelete: 'set null' }),
		positionX: real('position_x').notNull(),
		positionY: real('position_y').notNull(),
		/** Ids of the steps someone ticked or skipped. */
		ticked: text('ticked', { mode: 'json' }).$type<string[]>().notNull(),
		...timestamps
	},
	(table) => [uniqueIndex('canvas_guide_environment_uidx').on(table.environmentId, table.guide)]
);
