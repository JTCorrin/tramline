import type { AgentHello, Containment, NodeBuilds, ScanResult } from '@tramline/contracts';
import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { user } from './auth';
import { timestamps } from './projects';
import { environment } from './services';

/** `NODE_BUILDS` in the contracts. */
const NODE_BUILDS = ['any', 'only', 'never'] as const satisfies readonly NodeBuilds[];

/**
 * A connection to a compute provider (Proxmox, a cloud) that creates
 * machines. Like nodes, accounts belong to the install. The credentials are
 * one encrypted JSON object, checked against the adapter's schema.
 */
export const adapterAccount = sqliteTable('adapter_account', {
	id: text('id').primaryKey(),
	adapter: text('adapter').notNull(),
	name: text('name').notNull().unique(),
	credentials: text('credentials').notNull(),
	createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
	...timestamps
});

/** A machine running the Tramline agent. Nodes belong to the install, not an organization. */
export const node = sqliteTable('node', {
	id: text('id').primaryKey(),
	name: text('name').notNull().unique(),
	/** Which compute adapter manages it; `manual` for machines enrolled by hand. */
	adapter: text('adapter').notNull().default('manual'),
	/** The account that created the machine; removing the node destroys it there. */
	adapterAccountId: text('adapter_account_id').references(() => adapterAccount.id),
	/** The provider's ID for the machine. */
	providerNodeId: text('provider_node_id'),
	/**
	 * The GPUs of the size it was created as, as the provider describes them:
	 * where a GPU's memory comes from, since the driver doesn't say.
	 */
	offerGpu: text('offer_gpu', { mode: 'json' }).$type<OfferGpu>(),
	/** For a machine an adapter created: the region and size it was created in, to price it. */
	region: text('region'),
	offer: text('offer'),
	/**
	 * What the machine costs a month in US dollars, as someone entered it: for
	 * machines no provider prices (a box at home, a Proxmox VM), or to correct
	 * a provider's list price. Wins over the price catalog.
	 */
	monthlyCost: real('monthly_cost'),
	/** The pool that created it; the pool destroys it once it's idle. */
	poolId: text('pool_id').references((): AnySQLiteColumn => nodePool.id, { onDelete: 'set null' }),
	/** A spot machine: it takes only services that allow spot. */
	spot: integer('spot', { mode: 'boolean' }).notNull().default(false),
	/** When its provider was found to have taken this spot machine back. */
	reclaimedAt: integer('reclaimed_at', { mode: 'timestamp_ms' }),
	/** When a pool node was last seen running nothing; null while it runs something. */
	idleSince: integer('idle_since', { mode: 'timestamp_ms' }),
	/** sha256 of the agent's bearer token. */
	tokenHash: text('token_hash').notNull().unique(),
	/** Last hello from the agent. */
	info: text('info', { mode: 'json' }).$type<AgentHello>(),
	/** e.g. "Docker isn't running". */
	error: text('error'),
	lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }),
	/** Desired-state revision the agent last converged to. */
	revision: text('revision'),
	/** Takes no new deployments. */
	cordoned: integer('cordoned', { mode: 'boolean' }).notNull().default(false),
	/** Cordoned, with its stateless deployments moving elsewhere. */
	draining: integer('draining', { mode: 'boolean' }).notNull().default(false),
	/** Serves every public domain, forwarding to other nodes over the mesh. */
	edge: integer('edge', { mode: 'boolean' }).notNull().default(false),
	/** What it does with builds from source; a pool's machines follow their pool's instead. */
	builds: text('builds', { enum: NODE_BUILDS }).notNull().default('any'),
	/** Hosts the install's image registry; at most one node does. */
	registry: integer('registry', { mode: 'boolean' }).notNull().default(false),
	/** The node's password for the image registry (encrypted), made the first time it's needed. */
	registrySecret: text('registry_secret'),
	/** WireGuard public key the agent generated; the private key stays on the node. */
	meshPublicKey: text('mesh_public_key'),
	/** Its address in the mesh, assigned when it first reports a key. */
	meshAddress: text('mesh_address').unique(),
	/** `host:port` other nodes reach it on (UDP); null behind NAT. */
	meshEndpoint: text('mesh_endpoint'),
	/**
	 * An admin set `meshEndpoint` under the node's Settings, so it stays as
	 * they set it: what the agent says and the provider's address don't change it.
	 */
	meshEndpointPinned: integer('mesh_endpoint_pinned', { mode: 'boolean' }).notNull().default(false),
	/**
	 * For a machine an adapter created: its public address as the provider
	 * last reported it. A machine stopped and started can come back with a new
	 * one, while its agent still has the address it was enrolled with, so this
	 * one wins in the mesh endpoint.
	 */
	publicAddress: text('public_address'),
	/** Whether service containers there are contained, as the agent last reported. */
	containment: text('containment', { mode: 'json' }).$type<Containment>(),
	/** Whether failed SSH logins are read from its auth log, as the agent last reported. */
	sshWatch: text('ssh_watch', { enum: ['watching', 'unavailable', 'off'] }),
	/** The latest agent update asked for from the Nodes page, and how the agent says it went. */
	agentUpdate: text('agent_update', { mode: 'json' }).$type<AgentUpdate>(),
	/** A restart asked for from Tramline: while it's under way, and if it failed. */
	machineAction: text('machine_action', { mode: 'json' }).$type<MachineAction>(),
	/**
	 * The most CPUs, memory and GPUs the node is believed to have: what it had
	 * when it enrolled, raised by a resize Tramline made or by an admin. A
	 * hello reporting more (a stolen node token posing as a huge machine, to
	 * draw every organization's workloads) is held back to this.
	 */
	capacity: text('capacity', { mode: 'json' }).$type<NodeCapacity>(),
	/**
	 * What the agent reported that wasn't believed, for an admin to accept:
	 * more than its capacity, or a new WireGuard key. A node's key only
	 * changes when its agent is reinstalled; a stolen token sending a new one
	 * would take the node's place in the mesh.
	 */
	unconfirmed: text('unconfirmed', { mode: 'json' }).$type<UnconfirmedHello>(),
	/**
	 * The services' public ports its provider's firewall was last asked to let
	 * through, on a machine an adapter created. Null until there's one.
	 */
	machinePorts: text('machine_ports', { mode: 'json' }).$type<MachinePorts>(),
	/** The certificates its agent last said it has, or waits for, to give to services. */
	certificates: text('certificates', { mode: 'json' }).$type<
		{ host: string; expiresAt: string | null }[]
	>(),
	...timestamps
});

export interface MachinePorts {
	ports: { port: number; allow: string[] }[];
	/** Why the provider didn't do it, and when to ask again (epoch ms). */
	error: string | null;
	failures: number;
	retryAt: number;
}

export interface NodeCapacity {
	cpus: number;
	memoryMb: number;
	gpus: number;
}

export interface UnconfirmedHello {
	/** What it reported, when that's more than its capacity. */
	capacity?: { cpus: number; memoryMb: number; gpus: AgentHello['gpus'] };
	/** The WireGuard key and endpoint it sent in place of the one it has. */
	mesh?: { publicKey: string; endpoint: string | null };
	at: string;
}

/** A machine size's GPUs: `count` of `model`, each with `vramGb` (null when the provider doesn't say). */
export interface OfferGpu {
	model: string;
	count: number;
	vramGb: number | null;
}

/**
 * A restart or resize of a node's machine, through its provider. `working` while the
 * provider is asked; `waiting` once it has restarted it, until the agent
 * says hello again, which clears it; `failed` with the reason.
 */
export interface MachineAction {
	kind: 'restart' | 'resize';
	/** The size a resize moves the machine to; its node's `offer` becomes this once the provider has done it. */
	offer?: string | null;
	state: 'working' | 'waiting' | 'failed';
	error: string | null;
	requestedBy: string | null;
	requestedAt: string;
	/** When the provider finished: the agent's next hello after this means it's back. */
	sentAt: string | null;
	/** The size the agent gave when it connected before the provider had finished. */
	cameBack?: { cpus: number; memoryMb: number; gpus: AgentHello['gpus'] };
}

export interface AgentUpdate {
	id: string;
	state: 'requested' | 'running' | 'succeeded' | 'failed';
	detail: string | null;
	error: string | null;
	requestedBy: string | null;
	requestedAt: string;
	finishedAt: string | null;
}

/**
 * A one-time token a new machine trades for its node token. Only the hash is
 * kept; it expires after an hour and can be used once.
 */
export const joinToken = sqliteTable('join_token', {
	id: text('id').primaryKey(),
	tokenHash: text('token_hash').notNull().unique(),
	/** The name the node gets. */
	name: text('name').notNull(),
	/** The node starts cordoned. */
	cordoned: integer('cordoned', { mode: 'boolean' }).notNull().default(false),
	/** For a machine an adapter created: the account, and the machine it made. */
	adapterAccountId: text('adapter_account_id').references(() => adapterAccount.id),
	providerNodeId: text('provider_node_id'),
	region: text('region'),
	offer: text('offer'),
	offerGpu: text('offer_gpu', { mode: 'json' }).$type<OfferGpu>(),
	/** A spot machine was asked for. */
	spot: integer('spot', { mode: 'boolean' }).notNull().default(false),
	/** The pool that asked for the machine. */
	poolId: text('pool_id').references((): AnySQLiteColumn => nodePool.id, { onDelete: 'set null' }),
	/**
	 * sha256 of the ID in the machine's cloud-init seed URL, and the user data
	 * it serves (encrypted; it holds the join token). Both go once it enrolls.
	 */
	seedHash: text('seed_hash').unique(),
	seed: text('seed'),
	createdBy: text('created_by'),
	expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
	usedAt: integer('used_at', { mode: 'timestamp_ms' }),
	/** The node it enrolled. */
	nodeId: text('node_id').references(() => node.id, { onDelete: 'set null' }),
	/**
	 * A replacement token: the existing node it enrolls the machine as again,
	 * with a new node token, keeping the node's name and workloads.
	 */
	replaces: text('replaces').references((): AnySQLiteColumn => node.id, { onDelete: 'cascade' }),
	...timestamps
});

/** A size a node pool grows with, as offered when it was chosen. */
export interface PoolSizeRow {
	offer: string;
	offerName: string;
	vcpus: number;
	memoryMb: number;
	gpu: OfferGpu | null;
	/** The spot price, for a spot pool. */
	hourly: number | null;
}

/**
 * Machines Tramline adds and removes by itself: an account, a region and one
 * or more sizes, between a minimum and a maximum. The sizes and prices are
 * kept from when they were chosen, to check what fits and what it costs.
 */
export const nodePool = sqliteTable('node_pool', {
	id: text('id').primaryKey(),
	name: text('name').notNull().unique(),
	adapterAccountId: text('adapter_account_id')
		.notNull()
		.references(() => adapterAccount.id),
	region: text('region').notNull(),
	offer: text('offer').notNull(),
	offerName: text('offer_name').notNull(),
	vcpus: integer('vcpus').notNull(),
	memoryMb: integer('memory_mb').notNull(),
	gpu: text('gpu', { mode: 'json' }).$type<OfferGpu>(),
	/** Its machines are spot machines; `hourly` is then the spot price. */
	spot: integer('spot', { mode: 'boolean' }).notNull().default(false),
	/** What its machines do with builds from source. */
	builds: text('builds', { enum: NODE_BUILDS }).notNull().default('any'),
	hourly: real('hourly'),
	/**
	 * Every size it grows with, cheapest first; the columns above are the first
	 * of them. null for pools made with one size, before pools had several.
	 */
	sizes: text('sizes', { mode: 'json' }).$type<PoolSizeRow[]>(),
	/** The environment it serves; every environment when `forEnvironment` is false. */
	forEnvironment: integer('for_environment', { mode: 'boolean' }).notNull().default(false),
	environmentId: text('environment_id').references(() => environment.id, { onDelete: 'set null' }),
	minNodes: integer('min_nodes').notNull().default(0),
	maxNodes: integer('max_nodes').notNull(),
	idleMinutes: integer('idle_minutes').notNull().default(15),
	monthlyCap: real('monthly_cap'),
	/** Where its machines reach this install, when no tunnel or setting says (the address it was made at). */
	origin: text('origin').notNull(),
	removing: integer('removing', { mode: 'boolean' }).notNull().default(false),
	error: text('error'),
	errorAt: integer('error_at', { mode: 'timestamp_ms' }),
	activity: text('activity'),
	activityAt: integer('activity_at', { mode: 'timestamp_ms' }),
	createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
	...timestamps
});

/** Builds as last reported by a node's agent. Replaced wholesale on every report. */
export const build = sqliteTable(
	'build',
	{
		deploymentId: text('deployment_id').primaryKey(),
		nodeId: text('node_id')
			.notNull()
			.references(() => node.id, { onDelete: 'cascade' }),
		state: text('state', { enum: ['running', 'succeeded', 'failed'] }).notNull(),
		image: text('image'),
		commit: text('commit'),
		error: text('error'),
		scan: text('scan', { mode: 'json' }).$type<ScanResult>(),
		updatedAt: timestamps.updatedAt
	},
	(table) => [index('build_node_idx').on(table.nodeId)]
);

/** Containers as last reported by a node's agent. Replaced wholesale on every report. */
export const container = sqliteTable(
	'container',
	{
		name: text('name').primaryKey(),
		nodeId: text('node_id')
			.notNull()
			.references(() => node.id, { onDelete: 'cascade' }),
		deploymentId: text('deployment_id').notNull(),
		replica: integer('replica').notNull(),
		state: text('state', {
			enum: ['pulling', 'starting', 'running', 'restarting', 'exited', 'error']
		}).notNull(),
		healthy: integer('healthy', { mode: 'boolean' }),
		exitCode: integer('exit_code'),
		restartCount: integer('restart_count').notNull().default(0),
		error: text('error'),
		startedAt: integer('started_at', { mode: 'timestamp_ms' }),
		imageDigest: text('image_digest'),
		updatedAt: timestamps.updatedAt
	},
	(table) => [
		index('container_deployment_idx').on(table.deploymentId),
		index('container_node_idx').on(table.nodeId)
	]
);

/**
 * People who manage this install's nodes. Granted explicitly: the first by
 * the one-time setup token, later ones by an existing admin.
 */
export const installAdmin = sqliteTable('install_admin', {
	userId: text('user_id')
		.primaryKey()
		.references(() => user.id, { onDelete: 'cascade' }),
	grantedBy: text('granted_by'),
	grantedAt: integer('granted_at', { mode: 'timestamp_ms' })
		.notNull()
		.$defaultFn(() => new Date())
});

/**
 * The install's tunnel, which gives nodes elsewhere a public address for
 * this install without opening a port. There is at most one row. Tramline
 * created the tunnel and its DNS record with `apiToken`, and removes them
 * with it; `tunnelToken` is what the connector runs with. Both are encrypted.
 */
export const publicTunnel = sqliteTable('public_tunnel', {
	id: text('id').primaryKey(),
	provider: text('provider').$type<'cloudflare'>().notNull(),
	hostname: text('hostname').notNull(),
	apiToken: text('api_token').notNull(),
	accountId: text('account_id').notNull(),
	zoneId: text('zone_id').notNull(),
	zoneName: text('zone_name').notNull(),
	tunnelId: text('tunnel_id').notNull(),
	dnsRecordId: text('dns_record_id').notNull(),
	tunnelToken: text('tunnel_token').notNull(),
	/** Where the connector reaches this install, e.g. http://localhost:3000. */
	originUrl: text('origin_url').notNull(),
	/** The node that runs the connector; null when it's run by hand. */
	nodeId: text('node_id').references(() => node.id, { onDelete: 'set null' }),
	/**
	 * DNS records Tramline made for services published through the tunnel, by
	 * hostname. Kept here rather than with the domains, so a record whose domain
	 * went away (its service or environment was deleted) is still found and removed.
	 */
	appRecords: text('app_records', { mode: 'json' }).$type<Record<string, string>>(),
	createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
	...timestamps
});
