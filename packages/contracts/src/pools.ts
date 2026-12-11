import { z } from 'zod';
import { EntityId } from './ids';

/**
 * Node pools: machines Tramline creates and destroys by itself. A pool is an
 * adapter account, a region and one or more sizes. When a deployment can't be
 * placed anywhere and would fit one of them, the pool adds a machine of the
 * cheapest size that fits (up to its maximum and spend cap); a machine that
 * has run nothing for `idleMinutes` is destroyed (down to its minimum).
 */

/**
 * What a node does with builds from source: `any` builds and runs services;
 * `only` is a build machine, which builds for every node and runs nothing
 * else (its images reach the others through the install's image registry);
 * `never` runs services and leaves building to the others, for a machine too
 * small to build next to what it runs.
 */
export const NODE_BUILDS = ['any', 'only', 'never'] as const;
export const NodeBuilds = z.enum(NODE_BUILDS);
export type NodeBuilds = z.infer<typeof NodeBuilds>;

/** Sizes one pool can grow with. */
export const MAX_POOL_SIZES = 5;

const OFFER_ID = z.string().trim().min(1).max(128);

/** A size a pool grows with, and what it pays for one. */
export const PoolSize = z.object({
	id: z.string(),
	name: z.string(),
	vcpus: z.number().int(),
	memoryMb: z.number().int(),
	/** Its GPUs; a pool of GPU machines only grows for work that needs GPUs. */
	gpu: z
		.object({ model: z.string(), count: z.number().int(), vramGb: z.number().nullable() })
		.nullable(),
	/** What it pays: the spot price for a spot pool. null when the provider doesn't say (e.g. Proxmox without a price). */
	hourly: z.number().nullable()
});
export type PoolSize = z.infer<typeof PoolSize>;

const POOL_NAME = z
	.string()
	.trim()
	.min(1)
	.max(30)
	.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, {
		message: 'Use lowercase letters, numbers and dashes'
	});

const limits = {
	minNodes: z.number().int().min(0).max(50),
	maxNodes: z.number().int().min(0).max(50),
	/** Destroy a machine after it has run nothing for this long. */
	idleMinutes: z
		.number()
		.int()
		.min(5)
		.max(7 * 24 * 60),
	/** Never grow past this estimated monthly cost, in the offer's currency (USD). */
	monthlyCap: z.number().positive().max(1_000_000).nullable()
};

export const NodePool = z.object({
	id: z.string(),
	name: z.string(),
	account: z.object({ id: z.string(), name: z.string(), adapter: z.string() }),
	region: z.string(),
	/** Its cheapest size: the first of `sizes`. */
	offer: PoolSize,
	/** The sizes it grows with, cheapest first. */
	sizes: z.array(PoolSize).min(1),
	/**
	 * Its machines are spot machines: they take only services that allow spot,
	 * and one the provider takes back is replaced.
	 */
	spot: z.boolean(),
	/** What its machines do with builds; a pool of build machines (`only`) grows for waiting builds. */
	builds: NodeBuilds,
	/** The environment it serves, or null for every environment. */
	environment: z.object({ id: z.string(), name: z.string(), project: z.string() }).nullable(),
	/** It was for an environment that has since been deleted; it only shrinks. */
	orphaned: z.boolean(),
	...limits,
	/** Its machines: enrolled nodes, and ones still being created. */
	nodes: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			/** Its size's name; null when the machine's size isn't known. */
			size: z.string().nullable(),
			idleSince: z.iso.datetime().nullable()
		})
	),
	provisioning: z.number().int(),
	/**
	 * Estimated monthly cost now, each machine at its size's price, and at its
	 * maximum with every machine of its dearest size (730 hours a month).
	 */
	monthly: z.object({ now: z.number(), max: z.number() }).nullable(),
	/** Removing: its machines are draining, and it goes once they're destroyed. */
	removing: z.boolean(),
	/** What the autoscaler last couldn't do, e.g. a provider error. */
	error: z.string().nullable(),
	errorAt: z.iso.datetime().nullable(),
	/** The latest thing the autoscaler did, e.g. "Added web-7f3a for a waiting deployment". */
	activity: z.string().nullable(),
	activityAt: z.iso.datetime().nullable(),
	createdAt: z.iso.datetime()
});
export type NodePool = z.infer<typeof NodePool>;

export const CreateNodePool = z
	.object({
		name: POOL_NAME,
		account: EntityId,
		region: z.string().trim().min(1).max(64),
		/** One size; or give `offers`. */
		offer: OFFER_ID.optional(),
		/** The sizes it may grow with; it picks the cheapest that fits the work. */
		offers: z.array(OFFER_ID).min(1).max(MAX_POOL_SIZES).optional(),
		environmentId: EntityId.nullable().default(null),
		minNodes: limits.minNodes.default(0),
		maxNodes: limits.maxNodes.default(3),
		idleMinutes: limits.idleMinutes.default(15),
		monthlyCap: limits.monthlyCap.default(null),
		spot: z.boolean().default(false),
		builds: NodeBuilds.default('any')
	})
	.strict()
	.refine((p) => p.minNodes <= p.maxNodes, {
		message: 'The minimum is more than the maximum',
		path: ['minNodes']
	})
	.refine((p) => !!p.offer !== !!p.offers, {
		message: 'Give a size (offer) or sizes (offers)',
		path: ['offers']
	});
export type CreateNodePool = z.input<typeof CreateNodePool>;

export const UpdateNodePool = z
	.object({
		...limits,
		/** Replaces the sizes it grows with. Machines it already has keep theirs. */
		offers: z.array(OFFER_ID).min(1).max(MAX_POOL_SIZES),
		/** What its machines do with builds, the ones it has included. */
		builds: NodeBuilds
	})
	.partial()
	.strict()
	.refine((p) => p.minNodes === undefined || p.maxNodes === undefined || p.minNodes <= p.maxNodes, {
		message: 'The minimum is more than the maximum',
		path: ['minNodes']
	});
export type UpdateNodePool = z.infer<typeof UpdateNodePool>;

/** A machine an account's provider runs, carrying Tramline's tag, that no node or pending machine accounts for. */
export const LeftoverMachine = z.object({
	id: z.string(),
	name: z.string(),
	region: z.string().nullable(),
	status: z.string(),
	address: z.string().nullable()
});
export type LeftoverMachine = z.infer<typeof LeftoverMachine>;
