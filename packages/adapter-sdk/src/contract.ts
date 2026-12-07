import { z } from 'zod';

/**
 * The contract every compute adapter implements. The control plane only
 * talks to this, so scheduling, pricing and the UI never contain provider
 * code. An adapter only provisions a machine: once it boots, the agent
 * enrolls itself with the join token in its spec, the same way everywhere.
 */

export const Arch = z.enum(['amd64', 'arm64']);
export type Arch = z.infer<typeof Arch>;

/** Where machines can be created: a cloud region, or a Proxmox cluster node. */
export const Region = z.object({ id: z.string().min(1), name: z.string().min(1) });
export type Region = z.infer<typeof Region>;

/** The GPUs a machine size comes with. */
export const Gpu = z.object({
	model: z.string().min(1),
	count: z.number().int().positive(),
	/** Per GPU; null when the provider doesn't say. */
	vramGb: z.number().positive().nullable()
});
export type Gpu = z.infer<typeof Gpu>;

/** A machine size in a region, and what it costs. Offers feed price comparison. */
export const Offer = z.object({
	id: z.string().min(1),
	region: z.string().min(1),
	name: z.string().min(1),
	vcpus: z.number().int().positive(),
	memoryMb: z.number().int().positive(),
	diskGb: z.number().int().positive().nullable(),
	arch: Arch,
	gpu: Gpu.nullable(),
	/** US dollars an hour; null when unknown (hardware you own, say). */
	hourly: z.number().nonnegative().nullable(),
	spotHourly: z.number().nonnegative().nullable(),
	egressPerGb: z.number().nonnegative().nullable(),
	/**
	 * GB of traffic out a month the size comes with, which budget providers
	 * include; only what's past it is charged at `egressPerGb`. Missing or null
	 * when nothing is included.
	 */
	includedEgressGb: z.number().nonnegative().nullable().optional()
});
export type Offer = z.infer<typeof Offer>;

/** A machine as the provider sees it. */
export const ProviderNode = z.object({
	/** The provider's ID for it, used to look it up and destroy it. */
	id: z.string().min(1),
	name: z.string().min(1),
	region: z.string().nullable(),
	status: z.enum(['provisioning', 'running', 'stopped', 'error', 'unknown']),
	/** Its public or LAN address, once known. */
	address: z.string().nullable(),
	/** What a person has to do for it to enroll, when the adapter can't (e.g. run a command). */
	instructions: z.string().nullable()
});
export type ProviderNode = z.infer<typeof ProviderNode>;

/** What the control plane asks an adapter to create. */
export interface NodeSpec {
	/** The Tramline node name; adapters name the machine after it. */
	name: string;
	region: string;
	offer: string;
	install: {
		/** Where the agent reaches this install. */
		url: string;
		/** One-time join token; it expires after an hour. */
		token: string;
		/** The shell command that enrolls a machine that already has Docker. */
		command: string;
	};
	/** Cloud-init user data that installs Docker and enrolls the machine. */
	userData: string;
	/**
	 * Where cloud-init's NoCloud datasource can fetch the same user data
	 * (`<seedUrl>user-data`, `meta-data`), for providers that can hand a
	 * machine a URL but not a file: Proxmox, through its SMBIOS serial
	 * (`ds=nocloud;s=<seedUrl>`). It works until the machine enrolls.
	 */
	seedUrl: string;
	/**
	 * Make a spot (preemptible) machine, at the offer's `spotHourly`. Only
	 * asked of adapters whose `capabilities.spot` is true. When the provider
	 * takes a spot machine back, it's deleted rather than stopped, so
	 * `getNode` returns null and the control plane replaces it.
	 */
	spot?: boolean;
}

export interface AdapterCapabilities {
	/** `createNode` makes spot machines when `spec.spot` is set, and offers carry spot prices. */
	spot: boolean;
	arch: Arch[];
	/** Machines can be created through the provider's API, without a person. */
	autoProvision: boolean;
	/** Some offers come with GPUs. */
	gpus: boolean;
	/**
	 * `getNode` and `listNodes` see the provider's machines. False for an
	 * adapter that only hands back instructions, which then has nothing to list.
	 */
	inventory: boolean;
	/**
	 * `setEdge` opens and closes TCP 80 and 443 to one machine in the
	 * provider's firewall, so it can serve public domains. False where the
	 * firewall is the person's own (a home router, say).
	 */
	edgePorts: boolean;
	/**
	 * `resizeDisk` grows a machine's disk from Tramline. Missing means it can't;
	 * the person then grows it with their provider.
	 */
	diskResize?: boolean;
	/**
	 * How its spot machines hear they're about to be taken back, from their
	 * metadata service, so the agent can watch for it and the work can move
	 * before the machine goes. Missing when it makes no spot machines, or they
	 * get no notice.
	 */
	spotNotice?: 'aws-imds' | 'gcp-metadata' | 'azure-scheduled-events';
}

export interface ComputeAdapter<Creds = unknown> {
	meta: {
		/** Stable, lowercase: stored with accounts and nodes. */
		id: string;
		name: string;
		/** A lucide icon name. */
		icon: string;
		description: string;
	};
	/**
	 * Drives the "Connect account" form. Mark secret fields with
	 * `.meta({ secret: true })`: they're stored encrypted and never shown again.
	 */
	credentials: z.ZodType<Creds>;
	capabilities: AdapterCapabilities;
	/** "Test connection": throws a message a person can act on. */
	validate(creds: Creds): Promise<void>;
	listRegions(creds: Creds): Promise<Region[]>;
	listOffers(creds: Creds, region: string): Promise<Offer[]>;
	createNode(creds: Creds, spec: NodeSpec): Promise<ProviderNode>;
	/** null once the machine is gone. */
	getNode(creds: Creds, id: string): Promise<ProviderNode | null>;
	/** Machines this adapter created, to find orphans and drift. */
	listNodes(creds: Creds): Promise<ProviderNode[]>;
	/** Idempotent: destroying a machine that's already gone succeeds. */
	destroyNode(creds: Creds, id: string): Promise<void>;
	/**
	 * Opens (or closes) inbound TCP 80 and 443 from anywhere to this machine
	 * only, and nothing else, for a node that serves public domains. Required
	 * when `capabilities.edgePorts` is true. Idempotent: opening an open
	 * machine, or closing a closed one, succeeds.
	 */
	setEdge?(creds: Creds, id: string, open: boolean): Promise<void>;
	/**
	 * Grows the machine's boot disk to `sizeGb` and restarts it, so its OS grows
	 * the filesystem as it boots (Ubuntu's cloud images do). Disks only grow:
	 * throws for a size no bigger than now. Required when
	 * `capabilities.diskResize` is true.
	 */
	resizeDisk?(creds: Creds, id: string, sizeGb: number): Promise<void>;
}

/** Declares an adapter, keeping its credentials type. */
export const defineAdapter = <Creds>(adapter: ComputeAdapter<Creds>) => adapter;

/**
 * A failure the person connecting an account can act on, e.g. "The API
 * token was rejected". The control plane shows its message as it is.
 */
export class AdapterError extends Error {
	override name = 'AdapterError';
}
