import { z } from 'zod';

/** One service in one environment: what a move picks. */
export const MoveTarget = z.object({ serviceId: z.string(), environmentId: z.string() }).strict();
export type MoveTarget = z.infer<typeof MoveTarget>;

/**
 * Moves services from one node (the path's) to another. Without `services`
 * every service on the node moves. `dryRun` only says what would happen.
 */
export const MoveServices = z
	.object({
		to: z.string(),
		services: z.array(MoveTarget).min(1).max(200).optional(),
		dryRun: z.boolean().optional()
	})
	.strict();
export type MoveServices = z.infer<typeof MoveServices>;

/** What moving one service involves. */
export const MovePlanItem = z.object({
	serviceId: z.string(),
	environmentId: z.string(),
	service: z.string(),
	environment: z.string(),
	project: z.string(),
	/** `stateless`: the new deployment starts before the old one stops. `data`: down while its volume copies. */
	kind: z.enum(['stateless', 'data']),
	/** The data to copy, as far as is known (the newest backup's size until a move measures it). */
	bytes: z.number().int().nullable(),
	/** Roughly how long it's down for; 0 for stateless services, null when the data's size isn't known. */
	downtimeSeconds: z.number().int().nullable(),
	memoryMb: z.number(),
	cpus: z.number(),
	/** Why it can't move; empty when it can. */
	problems: z.array(z.string())
});
export type MovePlanItem = z.infer<typeof MovePlanItem>;

/**
 * A service moving between nodes.
 *
 * - `copying`: its data is crossing the mesh; the service is down (`data` only)
 * - `switching`: its new deployment is starting on the target node
 * - `succeeded`: running on the target node; the source's copy of its data
 *   is kept for a day, then deleted
 * - `failed`: it runs where it was, as before; the target's partial copy is deleted
 */
export const Move = z.object({
	id: z.string(),
	serviceId: z.string(),
	environmentId: z.string(),
	service: z.string(),
	environment: z.string(),
	kind: z.enum(['stateless', 'data']),
	from: z.object({ id: z.string().nullable(), name: z.string() }),
	to: z.object({ id: z.string().nullable(), name: z.string() }),
	status: z.enum(['copying', 'switching', 'succeeded', 'failed']),
	/** Bytes copied so far, and how many there are (once the sender has measured them). */
	bytes: z.number().int(),
	total: z.number().int().nullable(),
	/** The deployment that runs it on the target node. */
	deploymentId: z.string().nullable(),
	/** When the source node's copy of the data goes; null once gone, or when there's none. */
	oldCopyUntil: z.string().nullable(),
	error: z.string().nullable(),
	createdAt: z.string(),
	finishedAt: z.string().nullable()
});
export type Move = z.infer<typeof Move>;

export const MovePlan = z.object({
	from: z.object({ id: z.string(), name: z.string() }),
	to: z.object({ id: z.string(), name: z.string() }),
	services: z.array(MovePlanItem),
	/** Why nothing can move, e.g. the target node is offline or full; empty when it can. */
	problems: z.array(z.string()),
	/** Moves started; empty for a dry run, or when there were problems. */
	moves: z.array(Move)
});
export type MovePlan = z.infer<typeof MovePlan>;
