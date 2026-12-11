import { nodesOf, reservedOn } from './placement';
import { usableMemoryMb } from './overhead';

/**
 * A build never gets more than this, however big its node: the agent's own
 * ceiling (`BUILD_MEMORY_MB`), which `TRAMLINE_BUILD_MEMORY_MB` can lower.
 */
export const BUILD_MEMORY_MAX_MB = 4096;
/** A build starts on a node only with this much left there, or all of a small node's room. */
export const BUILD_MEMORY_FLOOR_MB = 1024;
/** And is never limited below this, so a crowded node still gets a chance to build. */
export const BUILD_MEMORY_MIN_MB = 512;

type Placed = Parameters<typeof reservedOn>[0] & {
	status: string;
	config: Parameters<typeof reservedOn>[0]['config'] & { source?: { type: string } | null };
};

/** A deployment building from source: the agent runs one such build at a time per node. */
export const isBuild = (d: { status: string; config: { source?: { type: string } | null } }) =>
	d.status === 'building' && d.config.source?.type === 'repo';

/** What a node's running work reserves there, leaving builds out. */
export function reservedByServices(deployments: Placed[], nodeId: string) {
	return deployments
		.filter((d) => !isBuild(d) && nodesOf(d).includes(nodeId))
		.reduce(
			(sum, d) => {
				const r = reservedOn(d, nodeId);
				return { memoryMb: sum.memoryMb + r.memoryMb, cpus: sum.cpus + r.cpus };
			},
			{ memoryMb: 0, cpus: 0 }
		);
}

/**
 * The memory a build on a node of `totalMb` may use: what's left for work
 * once the system's share and the services' reservations are taken out, at
 * most `BUILD_MEMORY_MAX_MB`. A build with no limit, or a fixed 4 GB on a
 * 2 GB machine, can take the whole machine down with it; capped, only the
 * build runs out of memory.
 */
export function buildMemoryMb(totalMb: number, reservedMb: number) {
	return Math.min(
		BUILD_MEMORY_MAX_MB,
		Math.max(BUILD_MEMORY_MIN_MB, usableMemoryMb(totalMb) - reservedMb)
	);
}

/**
 * The least a node must have left before a build is placed there: 1 GB, or
 * on a machine too small ever to have that, all the room it has when empty.
 */
export const buildFloorMb = (totalMb: number) =>
	Math.min(BUILD_MEMORY_FLOOR_MB, usableMemoryMb(totalMb));

/**
 * Whether a node has room to start a build. `reservedMb` counts everything
 * placed there, a build already going included.
 */
export const roomToBuild = (totalMb: number, reservedMb: number) =>
	usableMemoryMb(totalMb) - reservedMb >= buildFloorMb(totalMb);
