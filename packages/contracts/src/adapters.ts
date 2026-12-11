import { z } from 'zod';
import { NODE_NAME } from './agent';
import { EntityId } from './ids';
import { GpuRequest } from './services';

/**
 * Compute adapters and the accounts that connect them. Accounts belong to the
 * install, like nodes, and only install admins manage them. Credentials are
 * stored encrypted; secret fields never come back.
 */

/** One field of an adapter's generated "Connect account" form. */
export const CredentialField = z.object({
	key: z.string(),
	label: z.string(),
	description: z.string().nullable(),
	type: z.enum(['string', 'number', 'boolean', 'enum']),
	options: z.array(z.string()).nullable(),
	required: z.boolean(),
	/** Never shown again once saved; left blank, the saved value stays. */
	secret: z.boolean(),
	/** Several lines, e.g. a PEM certificate or a JSON key. */
	multiline: z.boolean(),
	placeholder: z.string().nullable(),
	default: z.union([z.string(), z.number(), z.boolean()]).nullable()
});
export type CredentialField = z.infer<typeof CredentialField>;

export const AdapterInfo = z.object({
	id: z.string(),
	name: z.string(),
	icon: z.string(),
	description: z.string(),
	capabilities: z.object({
		spot: z.boolean(),
		arch: z.array(z.enum(['amd64', 'arm64'])),
		autoProvision: z.boolean(),
		gpus: z.boolean(),
		inventory: z.boolean(),
		/** Tramline opens TCP 80 and 443 in the provider's firewall for edge nodes. */
		edgePorts: z.boolean()
	}),
	/** Empty for an adapter that needs no account (`manual`). */
	fields: z.array(CredentialField),
	/** Its object storage, which buckets can be put on; null when it has none. */
	storage: z
		.object({
			keyScope: z.enum(['service', 'bucket', 'account']),
			encryptedAtRest: z.boolean(),
			/** Something to know before putting a bucket there, e.g. a minimum monthly charge. */
			note: z.string().nullable().optional()
		})
		.nullable()
		.optional()
});
export type AdapterInfo = z.infer<typeof AdapterInfo>;

export const AdapterAccount = z.object({
	id: z.string(),
	adapter: z.string(),
	name: z.string(),
	/** The saved credentials, without secret fields. */
	credentials: z.record(z.string(), z.unknown()),
	/** Nodes it provisioned that are enrolled, or still waiting to. */
	nodes: z.number().int(),
	createdAt: z.iso.datetime()
});
export type AdapterAccount = z.infer<typeof AdapterAccount>;

const CredentialInput = z
	.record(z.string().max(64), z.union([z.string().max(16_384), z.number(), z.boolean()]))
	.refine((r) => Object.keys(r).length <= 32, 'Too many credential fields');

export const CreateAdapterAccount = z
	.object({
		adapter: z.string().trim().min(1).max(32),
		name: z.string().trim().min(1).max(60),
		credentials: CredentialInput
	})
	.strict();
export type CreateAdapterAccount = z.infer<typeof CreateAdapterAccount>;

export const UpdateAdapterAccount = z
	.object({ name: z.string().trim().min(1).max(60), credentials: CredentialInput })
	.partial()
	.strict();
export type UpdateAdapterAccount = z.infer<typeof UpdateAdapterAccount>;

export const AdapterRegion = z.object({ id: z.string(), name: z.string() });
export type AdapterRegion = z.infer<typeof AdapterRegion>;

export const AdapterOffer = z.object({
	id: z.string(),
	region: z.string(),
	name: z.string(),
	vcpus: z.number().int(),
	memoryMb: z.number().int(),
	diskGb: z.number().int().nullable(),
	arch: z.enum(['amd64', 'arm64']),
	gpu: z
		.object({ model: z.string(), count: z.number().int(), vramGb: z.number().nullable() })
		.nullable(),
	hourly: z.number().nullable(),
	spotHourly: z.number().nullable(),
	egressPerGb: z.number().nullable(),
	/** GB of traffic out a month included with the size; null when none is. */
	includedEgressGb: z.number().nullable()
});
export type AdapterOffer = z.infer<typeof AdapterOffer>;

/** Moves a node's machine to another of its region's sizes. */
export const ResizeNode = z.object({ offer: z.string().trim().min(1).max(128) }).strict();
export type ResizeNode = z.infer<typeof ResizeNode>;

/** The sizes a node's machine could move to, each with why not when it can't. */
export const NodeSizes = z.object({
	/** Its size now, when its provider still offers it. */
	current: AdapterOffer.nullable(),
	sizes: z.array(AdapterOffer.extend({ refused: z.string().nullable() })),
	/** The machine is stopped while its size changes, and may come back with a new public IP. */
	addressMayChange: z.boolean(),
	/** A bigger disk comes with a bigger size, for good: the machine can't move back down. */
	growsDisk: z.boolean(),
	shrink: z.boolean()
});
export type NodeSizes = z.infer<typeof NodeSizes>;

export const ProvisionNode = z
	.object({
		account: EntityId,
		name: NODE_NAME,
		region: z.string().trim().min(1).max(64),
		offer: z.string().trim().min(1).max(128),
		cordoned: z.boolean().default(false),
		/** A spot machine, at the size's spot price; only on accounts whose provider makes them. */
		spot: z.boolean().default(false)
	})
	.strict();
export type ProvisionNode = z.input<typeof ProvisionNode>;

/** A machine an adapter created that hasn't enrolled, or never did. */
export const ProvisioningNode = z.object({
	id: z.string(),
	name: z.string(),
	account: z.object({ id: z.string(), name: z.string(), adapter: z.string() }),
	/** The provider's ID for the machine. */
	machine: z.string().nullable(),
	region: z.string().nullable(),
	offer: z.string().nullable(),
	/** Past it, the join token no longer works and the machine can't enroll. */
	expiresAt: z.iso.datetime(),
	expired: z.boolean(),
	createdAt: z.iso.datetime()
});
export type ProvisioningNode = z.infer<typeof ProvisioningNode>;

/** What provisioning started: the join token's ID, and the machine as the provider sees it. */
export const ProviderNodeCreated = z.object({
	id: z.string(),
	name: z.string(),
	expiresAt: z.iso.datetime(),
	machine: z.object({
		id: z.string(),
		name: z.string(),
		region: z.string().nullable(),
		status: z.enum(['provisioning', 'running', 'stopped', 'error', 'unknown']),
		address: z.string().nullable(),
		/** What a person must do for it to enroll, when the adapter can't. */
		instructions: z.string().nullable()
	})
});
export type ProviderNodeCreated = z.infer<typeof ProviderNodeCreated>;

/** What a workload needs, to see where it could run and what that costs. */
export const PlacementRequest = z
	.object({
		vcpus: z.number().positive().max(512),
		memoryMb: z.number().int().min(64).max(4_194_304),
		/** Any architecture when absent. */
		arch: z.enum(['amd64', 'arm64']).optional(),
		gpus: GpuRequest.nullable().default(null),
		/** Rank by spot prices where there are any: cheaper, but the provider may take the machine back. */
		spot: z.boolean().default(false),
		/** GB a month it sends out to the internet, priced at each provider's egress rate. */
		egressGb: z.number().min(0).max(10_000_000).default(0),
		/** Regions to price now, besides the ones already kept. */
		regions: z
			.array(z.object({ account: EntityId, region: z.string().trim().min(1).max(64) }).strict())
			.max(20)
			.default([])
	})
	.strict();
export type PlacementRequest = z.input<typeof PlacementRequest>;

/** Where a workload could run: free room on nodes first, then machine sizes, cheapest first. */
export const Placement = z.object({
	/** Nodes with room for it now, which costs nothing more. */
	existing: z.array(
		z.object({
			nodeId: z.string(),
			name: z.string(),
			freeCpus: z.number(),
			freeMemoryMb: z.number().int(),
			freeGpus: z.number().int()
		})
	),
	offers: z.array(
		z.object({
			account: z.object({ id: z.string(), name: z.string(), adapter: z.string() }),
			offer: AdapterOffer,
			/** The price ranked by: spot when asked for and offered, else on-demand. */
			hourly: z.number().nullable(),
			/** `hourly` over an average month (730 hours), plus `egress`. */
			monthly: z.number().nullable(),
			/**
			 * What `egressGb` costs a month at the provider's rate, after the
			 * traffic the size includes; null when traffic was asked about and
			 * the provider doesn't say.
			 */
			egress: z.number().nullable(),
			spot: z.boolean(),
			fetchedAt: z.iso.datetime()
		})
	),
	/** The regions compared, and how their last price refresh went. */
	regions: z.array(
		z.object({
			account: z.object({ id: z.string(), name: z.string() }),
			region: z.string(),
			fetchedAt: z.iso.datetime().nullable(),
			error: z.string().nullable()
		})
	)
});
export type Placement = z.infer<typeof Placement>;

/** One service's share of what the nodes it runs on cost. */
export const ServiceCost = z.object({
	serviceId: z.string(),
	name: z.string(),
	/** US dollars a month; null when a node it runs on has no price. */
	monthly: z.number().nullable(),
	/** It reserves no CPU, memory or GPU, so it costs nothing on a node it shares. */
	unreserved: z.boolean(),
	/** A bucket on a provider's object storage: priced by what it holds, on no node. */
	storage: z.boolean().optional(),
	/** US dollars spent on it so far this month (UTC), counted while Tramline runs. */
	spent: z.number(),
	nodes: z.array(
		z.object({
			nodeId: z.string(),
			name: z.string(),
			/** The part of the node it reserves, 0 to 1. */
			share: z.number(),
			monthly: z.number().nullable()
		})
	)
});
export type ServiceCost = z.infer<typeof ServiceCost>;

/** What an environment's running services cost a month, from what they reserve on their nodes. */
export const EnvironmentCosts = z.object({
	environmentId: z.string(),
	/** US dollars a month, over the services with a price. */
	monthly: z.number(),
	/** Every node its services run on has a price. */
	complete: z.boolean(),
	/** Spent so far this month, services that have stopped or gone included. */
	spent: z.number(),
	services: z.array(ServiceCost)
});
export type EnvironmentCosts = z.infer<typeof EnvironmentCosts>;

export const ProjectCosts = z.object({
	projectId: z.string(),
	monthly: z.number(),
	complete: z.boolean(),
	spent: z.number(),
	environments: z.array(
		z.object({
			environmentId: z.string(),
			name: z.string(),
			monthly: z.number(),
			complete: z.boolean(),
			spent: z.number()
		})
	)
});
export type ProjectCosts = z.infer<typeof ProjectCosts>;
