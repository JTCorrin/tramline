import { z } from 'zod';

/**
 * Every Tramline entity id is a ULID with a short, readable prefix,
 * e.g. `prj_01JB8Z…`. Prefixes make ids self-describing in logs and URLs.
 */
export const ID_PREFIXES = {
	project: 'prj',
	environment: 'env',
	service: 'svc',
	deployment: 'dep',
	variable: 'var',
	node: 'node',
	nodePool: 'pool',
	change: 'chg',
	volume: 'vol',
	backup: 'bak',
	restore: 'rst',
	drill: 'drl',
	domain: 'dom',
	run: 'run',
	token: 'tok',
	trust: 'trs',
	invite: 'inv',
	adapterAccount: 'acct',
	join: 'jtk',
	alert: 'alr',
	tunnel: 'tun',
	openKey: 'opk',
	bucket: 'bkt',
	bucketKey: 'bky',
	move: 'mov',
	guide: 'gde'
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

/** A single-segment entity identifier, safe in URL paths and logs. */
export const EntityId = z
	.string()
	.trim()
	.min(1, 'ID is required')
	.max(128)
	.regex(/^[A-Za-z0-9_-]+$/, 'Invalid ID');
