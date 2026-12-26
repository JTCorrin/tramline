import { z } from 'zod';
import { Hostname } from './domains';
import { EntityId } from './ids';
import { BucketStorage } from './buckets';
import { ScanMode } from './scan';

export const SERVICE_KINDS = ['image', 'repo', 'database', 'bucket', 'empty'] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

export const DATABASE_ENGINES = ['postgres', 'mysql', 'redis', 'mongo'] as const;
export type DatabaseEngine = (typeof DATABASE_ENGINES)[number];

export const Position = z.object({ x: z.number(), y: z.number() });
export type Position = z.infer<typeof Position>;

export const Service = z.object({
	id: z.string(),
	projectId: z.string(),
	name: z.string(),
	kind: z.enum(SERVICE_KINDS),
	/** Icon hint for the canvas, e.g. a database engine. */
	icon: z.string().nullable(),
	position: Position,
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime()
});

export type Service = z.infer<typeof Service>;

const serviceName = z
	.string()
	.trim()
	.regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/, 'Use letters, numbers, dashes and underscores');

// ---- per-environment configuration -------------------------------------------

const optionalText = z
	.string()
	.trim()
	.max(500)
	.transform((v) => v || null)
	.nullable();

const hasTraversal = (value: string) => /(^|\/)\.\.(\/|$)/.test(value);
const hasControlChars = (value: string) => /[\0\r\n]/.test(value);

export const ServiceSource = z.discriminatedUnion('type', [
	z
		.object({
			type: z.literal('image'),
			image: z
				.string()
				.trim()
				.min(1, 'Image is required')
				.max(512)
				.regex(/^[^\s-][^\s]*$/, 'Enter a valid container image')
		})
		.strict(),
	z
		.object({
			type: z.literal('repo'),
			repo: z
				.string()
				.trim()
				.min(1, 'Repository is required')
				.max(512)
				.pipe(
					z.url({ protocol: /^https?$/, message: 'Use an http:// or https:// repository URL' })
				),
			branch: z
				.string()
				.trim()
				.min(1)
				.max(255)
				.regex(/^(?!-)(?!.*\.\.)[^\s~^:?*[\]\\]+$/, 'Enter a valid branch or ref name'),
			rootDirectory: z
				.string()
				.trim()
				.min(1)
				.max(500)
				.refine((p) => !hasTraversal(p) && !hasControlChars(p), "A path can't contain .."),
			/** GitHub App installation that grants access to a private repository. */
			installationId: EntityId.nullable().optional(),
			/** Deploy every push to `branch` (default true). */
			autoDeploy: z.boolean().optional()
		})
		.strict()
]);

export type ServiceSource = z.infer<typeof ServiceSource>;

const dockerfilePath = optionalText.refine(
	(value) =>
		value === null || (!hasTraversal(value) && !hasControlChars(value) && !value.startsWith('-')),
	"A Dockerfile path can't contain .. or start with -"
);

export const BuildConfig = z.object({
	builder: z.enum(['railpack', 'dockerfile']),
	dockerfilePath,
	buildCommand: optionalText,
	/** Vulnerability scanning of the image before it runs (built and pulled images alike). */
	scan: ScanMode,
	/**
	 * Gitignore-style patterns, relative to the repository root: a push
	 * deploys only if it changes a matching file. Empty means any change.
	 */
	watchPaths: z.array(z.string().trim().min(1).max(200)).max(50),
	/**
	 * Build again when only variables change. Off: the running image is reused,
	 * unless a changed variable is one frameworks bake in (`NEXT_PUBLIC_…`).
	 */
	rebuildOnVariableChange: z.boolean().optional()
});

export const RESTART_POLICIES = ['on_failure', 'always', 'never'] as const;

/** GPUs each replica of a service gets, whole and to itself. */
export const GpuRequest = z.object({
	count: z.number().int().min(1).max(16),
	/** Part of the model name, e.g. `A100` or `H100 80GB`; any model when null. */
	model: z.string().trim().min(1).max(64).nullable(),
	/** Memory each GPU must have, in GB; any when null. */
	minVramGb: z.number().int().min(1).max(1024).nullable()
});
export type GpuRequest = z.infer<typeof GpuRequest>;

/** Where a config file goes in the container, e.g. `/etc/kong/kong.yml`. */
const filePath = z
	.string()
	.trim()
	.max(500)
	.regex(/^\/[^\0\r\n]*[^/]$/, 'Use an absolute path to a file, like /etc/app/config.yml')
	.refine((path) => !hasTraversal(path), { message: "A path can't contain .." })
	.refine((path) => !/^\/(proc|sys|dev)(\/|$)/.test(path), {
		message: "Files can't go in /proc, /sys or /dev"
	});

/**
 * A file written into the container before it starts. `${{ KEY }}` in its
 * content is the service's own variable KEY, resolved when it deploys.
 */
export const ServiceFile = z
	.object({
		path: filePath,
		content: z.string().max(65_536, 'A file can be at most 64 KB')
	})
	.strict();
export type ServiceFile = z.infer<typeof ServiceFile>;

const healthcheckPath = optionalText.refine(
	(value) => value === null || /^\/\S*$/.test(value),
	'Use a path starting with /, like /health'
);

const DeployConfigShape = z.object({
	startCommand: optionalText,
	/**
	 * Run once for each deploy, in a container of the new image with the
	 * service's variables (no volume), before any replica starts: e.g.
	 * database migrations. The deploy goes ahead only if it exits 0; until then
	 * the running version keeps serving. Missing on services saved before it,
	 * which means none.
	 */
	preDeployCommand: optionalText.optional(),
	/**
	 * Arguments for the image's own entrypoint, as they are, without a shell:
	 * for an image whose entrypoint is a program that needs them (e.g.
	 * `edge-runtime start …`), which a start command can't do, as it runs in a
	 * shell behind that entrypoint. Not with a start command. Missing means the
	 * image's own.
	 */
	args: z.array(z.string().max(4096)).min(1).max(64).optional(),
	replicas: z.number().int().min(1).max(20),
	healthcheckPath,
	restartPolicy: z.enum(RESTART_POLICIES),
	cronSchedule: optionalText,
	/** Hard memory limit; null for no limit. */
	memoryMb: z.number().int().min(16).max(262_144).nullable(),
	/**
	 * Memory each replica reserves on its node, which the scheduler packs by.
	 * Null reserves the limit, if there is one.
	 */
	memoryRequestMb: z.number().int().min(16).max(262_144).nullable(),
	/** CPU cores each replica reserves, e.g. 0.25. Null reserves none. */
	cpuRequest: z.number().min(0.01).max(256).nullable(),
	/**
	 * GPUs each replica needs; it only runs on a node that has them free.
	 * Missing on services saved before GPUs existed, which means none.
	 */
	gpus: GpuRequest.nullable().optional(),
	/** Mount the container's root filesystem read-only (with a writable /tmp). */
	readOnlyRootFilesystem: z.boolean(),
	/** Run only on this node (its id); null lets the scheduler choose. */
	node: EntityId.nullable(),
	/**
	 * May run on spot machines, which cost less but which the provider can
	 * take back; it then moves elsewhere. Ignored for a service with a volume,
	 * whose data would go with the machine. Missing on services saved before
	 * spot, which means no.
	 */
	spot: z.boolean().optional(),
	/**
	 * Services (by name, in the same environment) this one starts after: it
	 * waits to be placed until each is online, and gets a few minutes of
	 * restarts while they finish starting. Missing means none.
	 */
	dependsOn: z.array(z.string().min(1).max(64)).max(20).optional(),
	/**
	 * Config files written into the container before it starts. Not with a
	 * read-only filesystem. Missing on services saved before files, which means none.
	 */
	files: z
		.array(ServiceFile)
		.max(20)
		.refine((files) => new Set(files.map((f) => f.path)).size === files.length, {
			message: 'Two files have the same path'
		})
		.optional()
});

function checkDeployInvariants(
	deploy: {
		startCommand?: string | null;
		args?: string[];
		memoryMb?: number | null;
		memoryRequestMb?: number | null;
		readOnlyRootFilesystem?: boolean;
		files?: ServiceFile[];
	},
	ctx: z.RefinementCtx
) {
	if (
		deploy.memoryMb != null &&
		deploy.memoryRequestMb != null &&
		deploy.memoryRequestMb > deploy.memoryMb
	) {
		ctx.addIssue({
			code: 'custom',
			path: ['memoryRequestMb'],
			message: 'Memory request cannot exceed the memory limit'
		});
	}
	if (deploy.readOnlyRootFilesystem && deploy.files?.length) {
		ctx.addIssue({
			code: 'custom',
			path: ['files'],
			message: "Config files can't be used with a read-only root filesystem"
		});
	}
	if (deploy.startCommand && deploy.args?.length) {
		ctx.addIssue({
			code: 'custom',
			path: ['startCommand'],
			message: 'This service runs its image with arguments of its own, so it has no start command'
		});
	}
}

export const DeployConfig = DeployConfigShape.superRefine(checkDeployInvariants);

function ipv4Range(cidr: string): [number, number] {
	const [ip, prefixStr] = cidr.split('/');
	const octets = ip!.split('.').map(Number);
	const address = ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
	const prefix = prefixStr === undefined ? 32 : Number(prefixStr);
	const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
	const start = (address & mask) >>> 0;
	const end = (start | (~mask >>> 0)) >>> 0;
	return [start, end];
}

const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];

const METADATA_RANGES: [number, number][] = [
	ipv4Range('169.254.0.0/16'),
	ipv4Range('168.63.129.16/32')
];
const HOST_LOCAL_RANGES: [number, number][] = [ipv4Range('127.0.0.0/8'), ipv4Range('0.0.0.0/8')];

/** An IPv4 address or block a service may reach past containment, e.g. 192.168.1.20 or 10.0.5.0/24. */
export const PRIVATE_CIDR = z
	.string()
	.trim()
	.pipe(z.union([z.ipv4(), z.cidrv4()]))
	.refine(
		(cidr) => {
			const range = ipv4Range(cidr);
			return !METADATA_RANGES.some((blocked) => overlaps(range, blocked));
		},
		{ message: "The cloud metadata endpoint can't be opened" }
	)
	.refine(
		(cidr) => {
			const range = ipv4Range(cidr);
			return !HOST_LOCAL_RANGES.some((blocked) => overlaps(range, blocked));
		},
		{ message: "Loopback and unspecified ranges can't be opened" }
	);

/** An IPv4 or IPv6 address or CIDR block, e.g. 203.0.113.7 or 198.51.100.0/24. */
export const CIDR = z
	.string()
	.trim()
	.pipe(z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]));

/** Host ports Tramline or the machine itself uses, and what for: no service can take one. */
const RESERVED_PORTS: [first: number, last: number, what: string][] = [
	[22, 22, 'SSH'],
	[80, 80, 'public domains'],
	[443, 443, 'public domains'],
	[2375, 2376, 'Docker'],
	[3000, 3000, 'Tramline'],
	[8780, 8780, "the tunnel's connector"],
	[30_000, 32_767, 'Postgres TCP proxies']
];

/** What a host port is kept for, or null when a service may have it. */
export const reservedPort = (port: number) =>
	RESERVED_PORTS.find(([first, last]) => port >= first && port <= last)?.[2] ?? null;

/**
 * A TCP port opened to the internet on the machine the service runs on, for
 * what isn't HTTP: mail, a game server, SSH for Git. Connections go straight
 * to the container, which sees each client's own address.
 */
export const PublicPort = z
	.object({
		/** The port on the machine's public address. */
		port: z
			.number()
			.int()
			.min(1)
			.max(65535)
			.refine((port) => !reservedPort(port), {
				error: (issue) => {
					const port = issue.input as number;
					return `Port ${port} is kept for ${reservedPort(port)}`;
				}
			}),
		/** The port the service listens on, in its container. */
		target: z.number().int().min(1).max(65535),
		/**
		 * Who may connect: IPv4 addresses or blocks, `0.0.0.0/0` for anyone. IPv4
		 * only, as Docker relays IPv6 itself, which hides the client's address.
		 */
		allow: z
			.array(
				z
					.string()
					.trim()
					.pipe(z.union([z.ipv4(), z.cidrv4()]))
			)
			.min(1, 'Say who may connect: addresses, or 0.0.0.0/0 for anyone')
			.max(50),
		/**
		 * On a forwarded port (`networking.publicPortsNode`): start each connection
		 * with a PROXY protocol header, which tells the service the client's address.
		 * The service has to expect one there. Missing means no.
		 */
		proxyProtocol: z.boolean().optional()
	})
	.strict();
export type PublicPort = z.infer<typeof PublicPort>;

/** Whether a port lets in only some addresses, which the node's firewall then has to enforce. */
export const isLimited = (port: { allow: string[] }) => !port.allow.some((a) => a.endsWith('/0'));

export const NetworkingConfig = z.object({
	port: z.number().int().min(1).max(65535).nullable(),
	/**
	 * Only other services use `port`: no domain is ever routed to it, so one the
	 * service has is just for its certificate. Missing means it's for websites too.
	 */
	privatePort: z.boolean().optional(),
	publicDomain: z.boolean(),
	/**
	 * Reach the service from outside Tramline through a TCP port on the edge
	 * nodes. Postgres only for now, and only over TLS.
	 */
	tcpProxy: z.boolean(),
	/** Addresses allowed through the TCP proxy; it stays closed while this is empty. */
	tcpAllowlist: z.array(CIDR).max(50),
	/**
	 * Private IPv4 ranges the service may reach, e.g. `192.168.1.20/32` for a
	 * NAS. Everything private (the LAN, the mesh, other environments, the host)
	 * is blocked otherwise; the cloud metadata endpoint never opens. Missing on
	 * services saved before containment, which means none.
	 */
	privateNetworks: z.array(PRIVATE_CIDR).max(50).optional(),
	/**
	 * TCP ports open to the internet on the machine the service is pinned to
	 * (`deploy.node`). Only an install admin changes them. The service then runs
	 * one replica, and stops before its replacement starts. Missing means none.
	 */
	publicPorts: z
		.array(PublicPort)
		.max(20)
		.refine((ports) => new Set(ports.map((p) => p.port)).size === ports.length, {
			message: 'Two entries open the same port'
		})
		.optional(),
	/**
	 * Another machine to open the public ports on, which passes connections to
	 * the service's own over the mesh: for a service at home behind a small
	 * public server. Missing or null: they open where the service runs.
	 */
	publicPortsNode: z.string().min(1).max(64).nullable().optional(),
	/**
	 * One of the service's own verified domains, whose certificate it gets as
	 * files in `CERTIFICATE_DIR`, for a service that does its own TLS (a mail
	 * server, say). Replaced there each time it's renewed. Missing means none.
	 */
	certificate: Hostname.nullable().optional()
});

/** The port a service's domains lead to, or null when they don't lead anywhere. */
export const webPort = ({ networking }: { networking: z.infer<typeof NetworkingConfig> }) =>
	networking.privatePort ? null : networking.port;

/** Where a service finds its domain's certificate: `tls.crt` (the whole chain) and `tls.key`. */
export const CERTIFICATE_DIR = '/etc/tramline/certificate';

/** Absolute path inside the container, e.g. `/var/lib/postgresql/data`. */
const mountPath = z
	.string()
	.trim()
	.max(500)
	.regex(/^\/[^\0\r\n]*$/, 'Use an absolute path, like /data')
	.refine((path) => !hasTraversal(path), { message: "A path can't contain .." })
	.refine(
		(path) => {
			const norm = path.replace(/\/+$/, '') || '/';
			return norm !== '/' && !/^\/(proc|sys|dev)(\/|$)/.test(norm);
		},
		{ message: 'Choose a directory for the data, like /data' }
	)
	.nullable();

/**
 * One persistent volume per service and environment. Its data survives
 * deploys; detaching it (a null mount path) keeps the data for later.
 */
export const VolumeConfig = z.object({ mountPath });

export const ServiceConfig = z.object({
	source: ServiceSource.nullable(),
	build: BuildConfig,
	deploy: DeployConfig,
	networking: NetworkingConfig,
	volume: VolumeConfig
});

export type ServiceConfig = z.infer<typeof ServiceConfig>;

/** A partial update to a service's configuration. Sections merge shallowly. */
export const ServiceConfigPatch = z
	.object({
		source: ServiceSource.nullable().optional(),
		build: BuildConfig.partial().strict().optional(),
		deploy: DeployConfigShape.partial().strict().superRefine(checkDeployInvariants).optional(),
		networking: NetworkingConfig.partial().strict().optional(),
		volume: VolumeConfig.partial().strict().optional()
	})
	.strict();

export type ServiceConfigPatch = z.infer<typeof ServiceConfigPatch>;

export const DEFAULT_SERVICE_CONFIG: ServiceConfig = {
	source: null,
	build: {
		builder: 'railpack',
		dockerfilePath: null,
		buildCommand: null,
		scan: 'warn',
		watchPaths: []
	},
	deploy: {
		startCommand: null,
		preDeployCommand: null,
		replicas: 1,
		healthcheckPath: null,
		restartPolicy: 'on_failure',
		cronSchedule: null,
		memoryMb: null,
		memoryRequestMb: null,
		cpuRequest: null,
		gpus: null,
		readOnlyRootFilesystem: false,
		node: null,
		spot: false
	},
	networking: {
		port: null,
		publicDomain: false,
		tcpProxy: false,
		tcpAllowlist: [],
		privateNetworks: [],
		publicPorts: [],
		publicPortsNode: null,
		certificate: null
	},
	volume: { mountPath: null }
};

/** Applies a patch to a config. Used by the server and for optimistic UI. */
export function mergeConfig(base: ServiceConfig, patch: ServiceConfigPatch): ServiceConfig {
	return {
		source: patch.source !== undefined ? patch.source : base.source,
		build: { ...base.build, ...patch.build },
		deploy: { ...base.deploy, ...patch.deploy },
		networking: { ...base.networking, ...patch.networking },
		volume: { ...base.volume, ...patch.volume }
	};
}

export const ServiceConfigView = z.object({
	/** The configuration of the last deploy, or null if the service was never deployed. */
	applied: ServiceConfig.nullable(),
	/** What the next deploy will use: applied config plus staged changes. */
	effective: ServiceConfig,
	staged: z.boolean()
});

export type ServiceConfigView = z.infer<typeof ServiceConfigView>;

// ---- create / update -----------------------------------------------------------

export const CreateService = z
	.object({
		projectId: EntityId,
		kind: z.enum(SERVICE_KINDS),
		/** Defaults to a name derived from the source. */
		name: serviceName.optional(),
		source: ServiceSource.optional(),
		/** Required when kind is `database`. */
		engine: z.enum(DATABASE_ENGINES).optional(),
		/**
		 * For a `bucket`: the compute account whose object storage it lives on,
		 * for good. Absent: self-hosted, on a node.
		 */
		storage: BucketStorage.optional(),
		position: Position.optional()
	})
	.strict();

export type CreateService = z.infer<typeof CreateService>;

export const UpdateService = z
	.object({ name: serviceName, position: Position, icon: z.string().trim().max(64).nullable() })
	.partial()
	.strict();

export type UpdateService = z.infer<typeof UpdateService>;

/** A table (or view) in the Postgres data browser. */
export const DataTable = z.object({
	schema: z.string(),
	name: z.string(),
	/** Postgres's estimate, from the last ANALYZE; -1 when unknown. */
	estimate: z.number().int()
});

export type DataTable = z.infer<typeof DataTable>;

/** One page of a table's rows. Long values are cut short. */
export const DataRows = z.object({
	columns: z.array(z.string()),
	rows: z.array(z.record(z.string(), z.unknown())),
	offset: z.number().int(),
	hasMore: z.boolean()
});

export type DataRows = z.infer<typeof DataRows>;
