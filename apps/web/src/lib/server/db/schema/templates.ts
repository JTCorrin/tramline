import type { Template } from '@tramline/contracts';
import { primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { organization, user } from './auth';
import { timestamps } from './projects';

/**
 * A template an organization keeps for itself, beside Tramline's gallery:
 * one saved from an environment, or a `tramline.json` someone uploaded. Only
 * that organization sees it. `template` is checked against the format when
 * it's saved, and again when it's installed.
 */
export const organizationTemplate = sqliteTable(
	'organization_template',
	{
		organizationId: text('organization_id')
			.notNull()
			.references(() => organization.id, { onDelete: 'cascade' }),
		/** The template's id, unique in the organization and never one of the gallery's. */
		key: text('key').notNull(),
		template: text('template', { mode: 'json' }).$type<Template>().notNull(),
		createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
		...timestamps
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.key] })]
);
