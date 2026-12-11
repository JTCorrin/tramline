import type { NodeBuilds } from '@tramline/contracts';
import type { NodeRow } from './registry';

/** What the scheduler knows of a node's pool. */
export interface PoolInfo {
	name: string;
	forEnvironment: boolean;
	environmentId: string | null;
	builds: NodeBuilds;
	/** Removing pools and ones kept at no machines grow no more. */
	removing: boolean;
	maxNodes: number;
}

/** What a deployment waiting for a build machine says; a pool of build machines grows for it. */
export const WAITING_FOR_BUILD_MACHINE = 'Waiting for a build machine';

/**
 * What a node does with builds from source (`any`, `only` or `never`): its
 * pool's setting for a pool's machine, else its own.
 */
export function buildsOf(
	n: Pick<NodeRow, 'builds' | 'poolId'>,
	pools?: Map<string, Pick<PoolInfo, 'builds'>>
): NodeBuilds {
	const pool = n.poolId ? pools?.get(n.poolId) : undefined;
	return pool?.builds ?? n.builds;
}

/** A deployment that builds from source and has no image yet. */
export const needsBuild = (dep: {
	image: string | null;
	config: { source?: { type: string } | null };
}) => dep.config.source?.type === 'repo' && !dep.image;
