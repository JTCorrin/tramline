import type { DatabaseEngine, GuideSummary } from '@tramline/contracts';

/** What can be added to a project from the context menu or command palette. */
export type AddServiceAction =
	| { kind: 'repo' }
	| { kind: 'image' }
	| { kind: 'database'; engine: DatabaseEngine }
	/** A self-hosted bucket: S3-compatible storage, run on a node. */
	| { kind: 'bucket' }
	| { kind: 'empty' }
	/** The guide picker, or one guide. */
	| { kind: 'guide'; guide?: GuideSummary }
	/** The template gallery, or one template in it. */
	| { kind: 'template'; template?: string };

export const DATABASES: { engine: DatabaseEngine; label: string }[] = [
	{ engine: 'postgres', label: 'PostgreSQL' },
	{ engine: 'mysql', label: 'MySQL' },
	{ engine: 'redis', label: 'Redis' },
	{ engine: 'mongo', label: 'MongoDB' }
];
