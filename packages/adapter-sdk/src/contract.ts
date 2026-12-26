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

/** A TCP port a service opens on its machine, and who may connect to it. */
export interface MachinePort {
	port: number;
	/** IPv4 addresses and CIDR ranges; `0.0.0.0/0` is anyone. Never empty. */
	allow: string[];
}

/** What changing a machine's size does, on this provider. */
export interface ResizeCapability {
	/** It can move to a smaller size as well as a bigger one. */
	shrink: boolean;
	/**
	 * A size with a bigger disk grows the machine's disk too, for good: it
	 * can't move back to a size with a smaller disk afterwards. False when the
	 * disk stays as it is, whatever the size.
	 */
	growsDisk: boolean;
	/**
	 * The machine is stopped and started, which may give it a new public
	 * address (one that isn't reserved, say). Tramline points the mesh at the
	 * new one when the agent says hello; the person may have DNS to change.
	 */
	addressMayChange: boolean;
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
	 * `setPorts` opens services' public TCP ports to one machine in the
	 * provider's firewall. Missing where the firewall is the person's own, or
	 * the provider has none for a single machine; they open them there.
	 */
	publicPorts?: boolean;
	/**
	 * `resizeDisk` grows a machine's disk from Tramline. Missing means it can't;
	 * the person then grows it with their provider.
	 */
	diskResize?: boolean;
	/**
	 * `restart` restarts a machine from Tramline, e.g. one that stopped
	 * answering because it ran out of memory. Missing means it can't; the
	 * person then restarts it with their provider.
	 */
	restart?: boolean;
	/**
	 * `resize` moves a machine to another of its region's sizes from Tramline.
	 * Missing means it can't; the person then adds a node of the size they
	 * want and moves its services there.
	 */
	resize?: ResizeCapability;
	/**
	 * How its spot machines hear they're about to be taken back, from their
	 * metadata service, so the agent can watch for it and the work can move
	 * before the machine goes. Missing when it makes no spot machines, or they
	 * get no notice.
	 */
	spotNotice?: 'aws-imds' | 'gcp-metadata' | 'azure-scheduled-events';
}

/** Who a provider's bucket keys can be limited to (see `StorageCapability.keyScope`). */
export type KeyScope = 'service' | 'bucket' | 'account';

/** A bucket on a provider's object storage. */
export interface StorageBucket {
	/** Its S3 name, made by Tramline: globally unique, 3–63 lowercase letters, digits and dashes. */
	name: string;
	region: string;
}

/** An S3 access key the provider made. Its secret is shown once, here. */
export interface StorageKey {
	/** The provider's ID for it, which `revokeKey` takes (often the access key ID itself). */
	id: string;
	accessKeyId: string;
	secretAccessKey: string;
}

/**
 * What a provider charges for a bucket in a region, in US dollars. Storage
 * and traffic past what a flat charge includes are billed by the `unit`:
 * a GB (10^9 bytes) or a GiB (2^30 bytes), as the provider's price list
 * says. Requests aren't counted: they're cents, and Tramline can't see them.
 */
export interface StoragePrices {
	unit: 'GB' | 'GiB';
	/** Per unit stored for a month. */
	storedPerUnitMonth: number;
	/** Per unit sent to the internet. */
	egressPerUnit: number;
	/**
	 * A flat monthly charge, and the storage and traffic it includes. `per`:
	 * each bucket pays it (a plan per bucket), or the account pays it once for
	 * all its buckets, which share what it includes.
	 */
	base?: {
		monthly: number;
		per: 'bucket' | 'account';
		includedUnits: number;
		includedEgressUnits: number;
	};
	/**
	 * The adapter's table has no price for this region, so this is the
	 * provider's usual one: shown as an estimate.
	 */
	estimate?: boolean;
	/** The provider's price page. */
	source: string;
}

/**
 * Object storage on the provider's account, S3-compatible. Optional: an
 * adapter without it only offers self-hosted buckets. Every call is
 * idempotent where it can be, so a retry after a failure is safe.
 */
export interface StorageCapability<Creds = unknown> {
	/**
	 * How narrowly a key can be limited. `service`: each key reaches only the
	 * one bucket it was made for, so every service gets its own; `bucket`:
	 * a bucket's services share one key (the provider allows only a few per
	 * bucket); `account`: a key reaches every bucket on the account.
	 */
	keyScope: KeyScope;
	/** The provider encrypts stored objects. */
	encryptedAtRest: boolean;
	/**
	 * Something a person should know before putting a bucket here, shown when
	 * they choose where it lives, e.g. a minimum monthly charge.
	 */
	note?: string;
	/** Regions buckets can be made in. */
	listRegions(creds: Creds): Promise<Region[]>;
	/** The S3 endpoint for a region, e.g. `https://s3.eu-west-1.amazonaws.com`. Pure: no API call. */
	endpoint(region: string): string;
	/** Makes a private bucket, public access blocked. Succeeds if it exists already. */
	createBucket(creds: Creds, bucket: StorageBucket): Promise<void>;
	/** Deletes every object (and version) in the bucket. */
	emptyBucket(creds: Creds, bucket: StorageBucket): Promise<void>;
	/** Deletes an empty bucket. Succeeds if it's gone already. */
	deleteBucket(creds: Creds, bucket: StorageBucket): Promise<void>;
	/**
	 * A key that can read and write this bucket (only, where `keyScope` is
	 * `service` or `bucket`), named `name`. Where `keyScope` is `account`, it's
	 * the account's one key, returned without a provider call: Tramline asks for
	 * it on every run, so a replaced key reaches the services using it.
	 */
	issueKey(creds: Creds, bucket: StorageBucket, name: string): Promise<StorageKey>;
	/** Revokes a key `issueKey` made. Succeeds if it's gone already. */
	revokeKey(creds: Creds, bucket: StorageBucket, keyId: string): Promise<void>;
	/** How much the bucket holds. */
	usage(creds: Creds, bucket: StorageBucket): Promise<{ objects: number; bytes: number }>;
	/**
	 * What a bucket in the region costs, from the adapter's own price table
	 * (cite the page and the day it was checked). Null when it doesn't know.
	 * Tramline asks about once a day per bucket and keeps the answer, so it
	 * may make a call (e.g. for an exchange rate) but shouldn't need one.
	 */
	prices?(region: string): Promise<StoragePrices | null>;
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
	 * Makes these the only public ports open to this machine, each to the
	 * addresses in its `allow`: it replaces what an earlier call opened, and an
	 * empty list closes them all. The mesh port and `setEdge`'s ports aren't
	 * public ports: they stay as they are, whichever is called first or last.
	 * Other machines' ports never change. A port that stays keeps working
	 * while others change. Required when `capabilities.publicPorts` is true.
	 * Idempotent; for a machine that's gone, an empty list succeeds and any
	 * other throws. `destroyNode` cleans up whatever this made.
	 */
	setPorts?(creds: Creds, id: string, ports: MachinePort[]): Promise<void>;
	/**
	 * Grows the machine's boot disk to `sizeGb` and restarts it, so its OS grows
	 * the filesystem as it boots (Ubuntu's cloud images do). Disks only grow:
	 * throws for a size no bigger than now. Required when
	 * `capabilities.diskResize` is true.
	 */
	resizeDisk?(creds: Creds, id: string, sizeGb: number): Promise<void>;
	/**
	 * Restarts the machine, the way pressing its reset button would: it
	 * doesn't wait for a hung OS to shut down. Resolves once the provider has
	 * the restart under way, not once the machine is back. Required when
	 * `capabilities.restart` is true.
	 */
	restart?(creds: Creds, id: string): Promise<void>;
	/**
	 * Moves a machine Tramline created to another size (`offer`, an offer ID
	 * in its region): stops it when the provider needs that, changes its size
	 * and starts it again. Its disk and data stay, as does its address unless
	 * `capabilities.resize.addressMayChange`. Throws, before stopping
	 * anything, when the size can't be had (unknown, too small for its disk,
	 * smaller when `shrink` is false). Resolves once the provider is starting
	 * it at the new size.
	 */
	resize?(creds: Creds, id: string, offer: string): Promise<void>;
	/** Buckets on the provider's object storage, when it has some and the adapter supports them. */
	storage?: StorageCapability<Creds>;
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
