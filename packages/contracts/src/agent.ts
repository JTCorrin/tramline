import { z } from 'zod';
import { Move } from './moves';
import { BackupKind } from './backups';
import { BUCKET_NAME } from './buckets';
import { NodeBuilds } from './pools';
import { ScanMode, ScanResult } from './scan';
import { PRIVATE_CIDR } from './services';

/**
 * Protocol between the control plane and node agents.
 *
 * Agents dial out over HTTPS (works behind NAT): they long-poll for the node's
 * full desired state, converge the local Docker daemon towards it, and report
 * what is actually running. Every exchange is idempotent.
 */

export const AGENT_PROTOCOL_VERSION = 1;

/**
 * What this build of the agent can do beyond the protocol's basics, so the
 * control plane can tell an old agent from a new one. Agents installed
 * before features were reported send none.
 */
/**
 * `files`: it writes a service's config files (`DesiredContainer.files`) into its containers.
 * `args`: it runs an image with arguments for its entrypoint (`DesiredContainer.args`).
 * `private-routes`: its ingress lets only holders of a key through (`IngressRoute.gate`).
 * `spot-notice`: it watches for a spot machine's notice (`DesiredState.spotNotice`).
 * `buckets`: it sets up a self-hosted bucket's Garage and loads its keys (`DesiredContainer.bucket`).
 * `registry`: it reaches the install's image registry, pushes what it builds there and can host it (`DesiredState.registry`).
 * `certificates`: it gives containers their domain's certificate (`DesiredState.certificates`).
 * `port-forwarding`: it opens ports for services on other nodes (`DesiredState.portForwards`), and passes on
 *   checks for their certificates (`DesiredState.ingress.challenges`).
 * `bucket-relay`: it carries the object browser's S3 requests to a Garage it runs (`DesiredState.bucketRequests`).
 */
export const AGENT_FEATURES = [
	'tunnel',
	'tunnel-routes',
	'self-update',
	'files',
	'args',
	'private-routes',
	'spot-notice',
	'control-plane-update',
	'buckets',
	'registry',
	'bucket-relay',
	'public-ports',
	// stops a container that's on its way out before starting another on its volume
	'volume-handover',
	'certificates',
	'port-forwarding'
] as const;
export type AgentFeature = (typeof AGENT_FEATURES)[number];

/** Where other nodes reach a node's WireGuard mesh: `host:port` or `[ipv6]:port`, port 1–65535. */
export const MESH_ENDPOINT = z
	.string()
	.trim()
	.max(260)
	.regex(/^(?:[A-Za-z0-9][A-Za-z0-9.-]{0,252}|\[[0-9a-fA-F:]+\]):(\d{1,5})$/, {
		message: 'Use host:port, e.g. 203.0.113.7:51820'
	})
	.refine(
		(value) => {
			const port = Number(value.slice(value.lastIndexOf(':') + 1));
			return port >= 1 && port <= 65535;
		},
		{ message: 'Port must be between 1 and 65535' }
	);

/** Sent when an agent starts, and whenever its environment changes. */
export const AgentHello = z.object({
	protocol: z.literal(AGENT_PROTOCOL_VERSION),
	agentVersion: z.string().max(64),
	/** From `AGENT_FEATURES`; strings, so a newer agent's features don't fail validation. */
	features: z.array(z.string().max(64)).max(32).optional(),
	hostname: z.string().max(255),
	os: z.string().max(64),
	arch: z.string().max(32),
	cpus: z.number().int().nonnegative(),
	memoryMb: z.number().int().nonnegative(),
	/** null when the Docker daemon is unreachable. */
	docker: z.object({ version: z.string().max(64) }).nullable(),
	dockerError: z.string().max(1024).nullable().optional(),
	/**
	 * The image the agent's container runs: the reference it was started from
	 * (e.g. `ghcr.io/jtcorrin/tramline-agent:latest`) and its image ID. null
	 * when the agent isn't running in a container, e.g. in development.
	 */
	image: z
		.object({ reference: z.string().max(512), id: z.string().max(128) })
		.nullable()
		.optional(),
	/** NVIDIA GPUs the node has, from its driver; VRAM when known. */
	gpus: z
		.array(z.object({ model: z.string().max(128), vramMb: z.number().int().nullable() }))
		.max(64)
		.optional(),
	/**
	 * Docker can hand GPUs to containers: the NVIDIA container toolkit is
	 * installed and registered as a runtime. GPUs without it can't be used.
	 */
	gpuRuntime: z.boolean().optional(),
	/**
	 * This node's WireGuard identity. The private key never leaves the node.
	 * `endpoint` is where other nodes can reach it (`host:port`, UDP), or null
	 * behind NAT.
	 */
	mesh: z
		.object({
			publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
			endpoint: MESH_ENDPOINT.nullable()
		})
		.nullable()
		.optional()
});

export type AgentHello = z.infer<typeof AgentHello>;

/** A Garage access key ID as Tramline makes them: `GK` and 24 hex digits, as Garage's own. */
export const GARAGE_KEY_ID = z.string().regex(/^GK[0-9a-f]{24}$/);

export const DesiredBucket = z.object({
	name: BUCKET_NAME,
	keys: z
		.array(z.object({ id: GARAGE_KEY_ID, secret: z.string().regex(/^[0-9a-f]{64}$/) }))
		.max(200)
});
export type DesiredBucket = z.infer<typeof DesiredBucket>;

/** What the agent found in a self-hosted bucket's Garage. */
export const BucketReport = z.object({
	/** The Garage container. */
	container: z.string().max(128),
	deploymentId: z.string().max(64),
	bucket: z.string().max(63),
	/** The bucket exists and Garage answers. */
	ready: z.boolean(),
	/** The access key IDs loaded into Garage, allowed on the bucket. */
	keys: z.array(z.string().max(64)).max(500),
	objects: z.number().int().nonnegative().nullable(),
	bytes: z.number().int().nonnegative().nullable(),
	error: z.string().max(2000).nullable()
});
export type BucketReport = z.infer<typeof BucketReport>;

export const DesiredContainer = z.object({
	/** Stable name, e.g. `tl-dep_123-0`; also the Docker container name. */
	name: z.string(),
	deploymentId: z.string(),
	serviceId: z.string(),
	environmentId: z.string(),
	replica: z.number().int().nonnegative(),
	image: z.string(),
	/** Run through `/bin/sh -c` when set. */
	command: z.string().nullable(),
	/**
	 * The container's command as it is, after the image's entrypoint, without a
	 * shell; instead of `command`. Only sent when set.
	 */
	args: z.array(z.string()).min(1).max(64).optional(),
	env: z.record(z.string(), z.string()),
	network: z.string(),
	/** DNS names on `network`: the service's private domain and a per-deployment alias. */
	aliases: z.array(z.string()),
	restartPolicy: z.enum(['on_failure', 'always', 'never']),
	port: z.number().int().nullable(),
	healthcheckPath: z.string().nullable(),
	memoryMb: z.number().int().nullable(),
	readOnlyRootFilesystem: z.boolean(),
	/** Named volumes the agent creates (labelled as its own) and mounts. */
	volumes: z.array(z.object({ name: z.string(), target: z.string() })).default([]),
	/**
	 * Serve TLS with a certificate the agent creates on the node for these
	 * names (the key never leaves the node). Postgres only for now.
	 */
	tls: z
		.object({ kind: z.literal('postgres'), names: z.array(z.string()).min(1) })
		.nullable()
		.default(null),
	/**
	 * The node's GPUs (by index) this replica gets, all of them its own. Only
	 * sent when there are some, so containers without GPUs keep their spec hash.
	 */
	gpus: z
		.array(z.string().regex(/^\d{1,2}$/))
		.min(1)
		.max(16)
		.optional(),
	/**
	 * Private ranges (IPv4 CIDR) this container may reach despite containment,
	 * e.g. a database on the LAN. Only sent when there are some.
	 */
	privateNetworks: z.array(PRIVATE_CIDR).min(1).max(50).optional(),
	/**
	 * TCP ports to publish on the host's IPv4 addresses, and who may connect
	 * (`0.0.0.0/0` for anyone). The agent starts a container whose ports are
	 * limited only once the firewall enforces it. Only sent when there are some.
	 */
	publicPorts: z
		.array(
			z.object({ port: z.number().int(), target: z.number().int(), allow: z.array(z.string()) })
		)
		.min(1)
		.max(20)
		.optional(),
	/**
	 * Files written into the container before it starts, their references
	 * resolved. Only sent when there are some.
	 */
	files: z
		.array(z.object({ path: z.string().startsWith('/'), content: z.string() }))
		.min(1)
		.max(20)
		.optional(),
	/**
	 * This container is a self-hosted bucket's Garage: once it runs, the agent
	 * makes the bucket and loads exactly these keys into it, each allowed to
	 * read and write it, and deletes any other. Only sent for one.
	 */
	bucket: DesiredBucket.optional()
});

export type DesiredContainer = z.infer<typeof DesiredContainer>;

/** Build a deployment's image from source. The agent reports progress in `AgentReport.builds`. */
export const DesiredBuild = z.object({
	deploymentId: z.string(),
	serviceId: z.string(),
	/** Build caches are kept per organization, so one can't poison another's. */
	organizationId: z.string().default('shared'),
	/** Clone URL without credentials. */
	repo: z.string(),
	/** Branch to build, or the commit to check out when known (e.g. from a push). */
	ref: z.string(),
	commit: z.string().nullable(),
	/** Short-lived credential for private repositories (a GitHub installation token). */
	token: z.string().nullable(),
	rootDirectory: z.string(),
	builder: z.enum(['railpack', 'dockerfile']),
	dockerfilePath: z.string().nullable(),
	buildCommand: z.string().nullable(),
	startCommand: z.string().nullable(),
	/** Tag for the resulting image, e.g. `tramline/svc_1:dep_1`. */
	image: z.string(),
	/** Passed as BuildKit secrets: available to build steps, never stored in the image or logs. */
	secrets: z.record(z.string(), z.string()),
	scan: ScanMode.default('warn'),
	/**
	 * Memory the build may use: what the node has left once the services
	 * placed there have their share. The agent also keeps it within the
	 * memory free when the build starts. Missing leaves it to the agent.
	 */
	memoryMb: z.number().int().positive().nullish(),
	/**
	 * Push the image to the install's registry once it's built, as
	 * `<repository>:<tag>`, and report it by its digest there, so other nodes
	 * can pull it. A push that fails leaves the image on this node, unless
	 * it's `required` (another node is to run it). Only sent when there's a
	 * registry.
	 */
	push: z
		.object({
			/** e.g. `127.0.0.1:19500/tramline/svc_1`. */
			repository: z.string(),
			tag: z.string(),
			required: z.boolean()
		})
		.optional()
});

export type DesiredBuild = z.infer<typeof DesiredBuild>;

/** A repository in the install's registry: `tramline/<service ID>`. */
/**
 * How the registry's gate knows a node's password: scrypt with these costs,
 * salted with the node's ID, so the host never holds a password it could replay.
 */
export const REGISTRY_SCRYPT = { N: 16_384, r: 8, p: 1, keyLength: 32 } as const;

export const REGISTRY_REPOSITORY = z.string().regex(/^tramline\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/);

/**
 * The install's image registry, which one node hosts and every node reaches
 * at `address` on its own loopback (through the mesh), so an image's name is
 * the same wherever it runs. Each node signs in with its own password.
 */
export const DesiredRegistry = z.object({
	/** `127.0.0.1:<port>`: Docker allows plain HTTP to loopback, and the mesh encrypts the rest. */
	address: z.string(),
	/** The mesh port it's forwarded on. */
	meshPort: z.number().int(),
	/** This node's credentials: its node ID, and a password only it gets. */
	username: z.string(),
	password: z.string(),
	/** Only on the node that hosts it. */
	host: z
		.object({
			/**
			 * Who may come in: each node by the scrypt of its password
			 * (`REGISTRY_SCRYPT`, salted with its username). Every node may pull; a
			 * node may push only the images it's building, by tag.
			 */
			grants: z.array(
				z.object({
					username: z.string(),
					passwordScrypt: z.string().regex(/^[0-9a-f]{64}$/),
					push: z.array(z.object({ repository: REGISTRY_REPOSITORY, tag: z.string() }))
				})
			),
			/**
			 * Clean up once (by `id`): untag every image but these, then let the
			 * registry delete what nothing tags. Only sent while nothing is building.
			 */
			sweep: z
				.object({
					id: z.string(),
					keep: z.array(
						z.object({
							repository: REGISTRY_REPOSITORY,
							digest: z.string().regex(/^sha256:[0-9a-f]{64}$/)
						})
					)
				})
				.nullable()
		})
		.nullable()
});

export type DesiredRegistry = z.infer<typeof DesiredRegistry>;

/**
 * Pull a registry image and scan it before it runs. Reported like a build,
 * with `image` set to the exact digest that was scanned.
 */
export const DesiredScan = z.object({
	deploymentId: z.string(),
	image: z.string(),
	scan: ScanMode.exclude(['off'])
});

export type DesiredScan = z.infer<typeof DesiredScan>;

/**
 * Back up a volume: a native dump taken inside the running database
 * container, or an archive of the volume. The agent compresses and encrypts
 * it with `key`, then uploads it to `url`, a presigned URL that allows only
 * that one upload. `url` and `key` are attached when the state is served.
 */
/**
 * How a job reaches a self-hosted bucket: the URL is signed for the bucket's
 * private name, which only answers on its environment's network, so the
 * agent sends it from its relay container there, to `container` (the bucket's
 * Garage on this node, or the mesh link to it on another).
 */
export const BackupVia = z.object({
	network: z.string(),
	container: z.string(),
	port: z.number().int()
});

export type BackupVia = z.infer<typeof BackupVia>;

export const DesiredBackup = z.object({
	id: z.string(),
	kind: BackupKind,
	/** The running database container, for native dumps. */
	container: z.string().nullable(),
	volume: z.string(),
	url: z.string().nullable().default(null),
	/** base64 AES-256 key. */
	key: z.string().nullable().default(null),
	via: BackupVia.nullable().default(null)
});

export type DesiredBackup = z.infer<typeof DesiredBackup>;

/**
 * Restore a backup: native dumps are loaded into the running database;
 * volume archives replace the volume's contents while the service's
 * containers are stopped (they start again afterwards).
 */
export const DesiredRestore = z.object({
	id: z.string(),
	kind: DesiredBackup.shape.kind,
	/** The running database container, for native dumps. */
	container: z.string().nullable(),
	/** Containers using the volume; stopped during a volume restore. */
	stop: z.array(z.string()),
	volume: z.string(),
	url: z.string().nullable().default(null),
	key: z.string().nullable().default(null),
	via: BackupVia.nullable().default(null)
});

export type DesiredRestore = z.infer<typeof DesiredRestore>;

/**
 * Copying a volume to another node, straight over the mesh, while the
 * service is stopped. The receiving node listens (inside a helper on its
 * mesh network, which its mesh container forwards `port` to); the sending
 * node checks it's there, stops the containers in `stop`, and streams the
 * volume as a tar archive. Both ends hash what crossed, and the control
 * plane only switches the service over when the two agree.
 */
export const DesiredTransfer = z.object({
	id: z.string(),
	role: z.enum(['send', 'receive']),
	/** The Docker volume: the same name on both nodes. */
	volume: z.string(),
	/** The mesh port the transfer crosses on. */
	port: z.number().int().min(1).max(65535),
	/** Proves the sender is the one the control plane sent; never stored by agents. */
	token: z.string(),
	/** Sending: containers using the volume, stopped (and kept stopped) from the copy on. */
	stop: z.array(z.string()).default([])
});
export type DesiredTransfer = z.infer<typeof DesiredTransfer>;

/** How a transfer is going on one end. `sha256` is the archive's, once it all crossed. */
export const TransferReport = z.object({
	id: z.string(),
	role: z.enum(['send', 'receive']),
	state: z.enum(['running', 'succeeded', 'failed']),
	bytes: z.number().int().nonnegative().default(0),
	/** The archive's expected size, once the sender has measured the volume. */
	total: z.number().int().nonnegative().nullable().default(null),
	sha256: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.nullable()
		.default(null),
	error: z.string().max(1000).nullable().default(null)
});
export type TransferReport = z.infer<typeof TransferReport>;

/**
 * A restore drill: fetch a backup and prove it can be restored, without
 * touching the service. Postgres dumps are loaded into a throwaway container
 * of `image`; other backups are fully decrypted, decompressed and parsed.
 */
export const DesiredDrill = z.object({
	id: z.string(),
	kind: DesiredBackup.shape.kind,
	/** The database's image, for a scratch restore. */
	image: z.string().nullable(),
	url: z.string().nullable().default(null),
	key: z.string().nullable().default(null),
	via: BackupVia.nullable().default(null)
});

export type DesiredDrill = z.infer<typeof DesiredDrill>;

/**
 * A read-only query for the data browser: the agent runs `sql` with psql
 * inside the database container (in a READ ONLY transaction with a statement
 * timeout) and posts the JSON result to `/api/agent/v1/queries/:id`.
 */
export const DesiredQuery = z.object({
	id: z.string(),
	container: z.string(),
	/** Built by the control plane; it returns one JSON value. */
	sql: z.string()
});

export type DesiredQuery = z.infer<typeof DesiredQuery>;

export const QueryResult = z.discriminatedUnion('ok', [
	z.object({ ok: z.literal(true), json: z.string().max(2_000_000) }),
	z.object({ ok: z.literal(false), error: z.string().max(2_000) })
]);

export type QueryResult = z.infer<typeof QueryResult>;

/** The most an object browser request or answer carries through the agent, in bytes. */
export const BUCKET_RELAY_MAX_BYTES = 8 * 1024 * 1024;
/** base64 of that, with room for the rest of the answer. */
const RELAY_BASE64_MAX = Math.ceil(BUCKET_RELAY_MAX_BYTES / 3) * 4;

/**
 * An S3 request for the object browser to a self-hosted bucket's Garage,
 * already signed by the control plane: the agent sends it, unchanged, to the
 * Garage container on its network (from a relay container there, since the
 * agent itself isn't on environment networks) and posts the response to
 * `/api/agent/v1/bucket-requests/:id`. It reaches that Garage container only.
 */
export const DesiredBucketRequest = z.object({
	/** `brq_` and hex: it also names the request's body file in the relay container. */
	id: z.string().regex(/^brq_[0-9a-f]{8,64}$/),
	/** The Garage container, which this node runs. */
	container: z.string(),
	/** Its environment network. */
	network: z.string(),
	method: z.enum(['GET', 'HEAD', 'PUT', 'POST', 'DELETE']),
	/** Path and query, e.g. `/tl-x?list-type=2`. */
	path: z.string().startsWith('/'),
	/** Port on the container, e.g. 3900. */
	port: z.number().int().min(1).max(65535),
	/** Every header to send, the signed `host` among them. */
	headers: z.record(z.string(), z.string()),
	/** base64; null for none. */
	body: z.string().max(RELAY_BASE64_MAX).nullable()
});

export type DesiredBucketRequest = z.infer<typeof DesiredBucketRequest>;

export const BucketRelayResult = z.discriminatedUnion('ok', [
	z.object({
		ok: z.literal(true),
		status: z.number().int(),
		headers: z.record(z.string(), z.string()),
		/** base64 */
		body: z.string().max(RELAY_BASE64_MAX)
	}),
	z.object({ ok: z.literal(false), error: z.string().max(2_000) })
]);

export type BucketRelayResult = z.infer<typeof BucketRelayResult>;

export const IngressRoute = z.object({
	host: z.string(),
	/** `alias:port` reachable on one of the environment networks. */
	upstreams: z.array(z.string()),
	network: z.string(),
	/** A user's own domain: HSTS covers this host only, never the domain's other subdomains. */
	custom: z.boolean().optional(),
	/**
	 * A private service's address: only requests carrying one of these keys in
	 * the `tramline_open` cookie reach it. Only ever sent to agents with the
	 * `private-routes` feature; an older one would serve the route to anyone.
	 */
	gate: z
		.object({
			keys: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(1000),
			/** Tramline's own address, which the page for visitors without a key links to. */
			signIn: z.string().nullable()
		})
		.optional()
});

export type IngressRoute = z.infer<typeof IngressRoute>;

export const MeshPeer = z.object({
	nodeId: z.string(),
	publicKey: z.string(),
	/** `host:port`; null when the peer is behind NAT and connects to us. */
	endpoint: z.string().nullable(),
	/** Mesh addresses routed to this peer: its own, plus nodes it relays for us. */
	allowedIps: z.array(z.string()),
	/** Keep the tunnel open through our NAT. */
	keepalive: z.boolean()
});

export type MeshPeer = z.infer<typeof MeshPeer>;

/**
 * A TCP port the mesh container forwards. Connections from this node's links
 * (and edge routes) go to the node running the service; connections arriving
 * over the tunnel go to the service itself.
 */
export const MeshForward = z.discriminatedUnion('to', [
	z.object({
		to: z.literal('remote'),
		port: z.number().int(),
		/** The mesh address of a node running the service (the first of `addresses`). */
		address: z.string(),
		/**
		 * Every node running the service, when its replicas are spread. Connections
		 * take turns between them and skip one that refuses. Older agents use `address`.
		 */
		addresses: z.array(z.string()).optional()
	}),
	z.object({
		to: z.literal('local'),
		port: z.number().int(),
		/** `alias:port` on `network`. */
		target: z.string(),
		network: z.string()
	})
]);

export type MeshForward = z.infer<typeof MeshForward>;

/** Makes a service on another node answer to its private name on this node's environment network. */
export const MeshLink = z.object({
	/** Container name, e.g. `tl-link-env_1-svc_1`. */
	name: z.string(),
	network: z.string(),
	alias: z.string(),
	/** The service's own port, which the link listens on. */
	port: z.number().int(),
	/** The mesh container's port for this service. */
	meshPort: z.number().int()
});

export type MeshLink = z.infer<typeof MeshLink>;

export const DesiredMesh = z.object({
	/** This node's mesh address. */
	address: z.string(),
	/** The whole mesh range, routed into the tunnel. */
	cidr: z.string(),
	listenPort: z.number().int(),
	/** Pass traffic between peers that can't reach each other. */
	relay: z.boolean(),
	peers: z.array(MeshPeer),
	forwards: z.array(MeshForward),
	links: z.array(MeshLink)
});

export type DesiredMesh = z.infer<typeof DesiredMesh>;

/**
 * A public TCP port for one service on an edge node. Connections from
 * outside `allow` are dropped, and a Postgres connection has to start TLS
 * with the database before anything else crosses.
 */
export const TcpProxy = z.object({
	/** Container name, e.g. `tl-tcp-env_1-svc_1`. */
	name: z.string(),
	/** Host port. */
	port: z.number().int(),
	protocol: z.literal('postgres'),
	allow: z.array(z.string()),
	/** `host:port` on `network`. */
	target: z.string(),
	network: z.string()
});

export type TcpProxy = z.infer<typeof TcpProxy>;

/**
 * The public ports one service on another node opens on this one. The agent
 * runs a small forwarder for it, which passes connections on over the mesh.
 */
export const PortForward = z.object({
	/** Container name, e.g. `tl-fwd-env_1-svc_1`. */
	name: z.string(),
	/** This node's mesh container, by its name on `network`. */
	host: z.string(),
	network: z.string(),
	ports: z
		.array(
			z.object({
				/** The port on this machine's IPv4 addresses. */
				port: z.number().int(),
				/** The mesh container's port for it. */
				meshPort: z.number().int(),
				/** Who may connect, `0.0.0.0/0` for anyone. */
				allow: z.array(z.string()),
				/** Tell the service each client's address, in a PROXY protocol header. */
				proxyProtocol: z.boolean()
			})
		)
		.min(1)
		.max(20)
});

export type PortForward = z.infer<typeof PortForward>;

/** The connector for the install's tunnel (`cloudflared`), on the node chosen to run it. */
export const DesiredTunnel = z.object({
	/** Container name, e.g. `tramline-tunnel-node_1`. */
	name: z.string(),
	image: z.string(),
	token: z.string()
});

export type DesiredTunnel = z.infer<typeof DesiredTunnel>;

/**
 * How a spot machine hears it's about to be taken back, from its metadata
 * service: AWS's IMDSv2 `spot/instance-action` (two minutes' notice), GCP's
 * `instance/preempted` (30 seconds) or Azure's Scheduled Events `Preempt`
 * (at least 30 seconds). The adapter says which its machines speak.
 */
export const SPOT_NOTICE_PROTOCOLS = [
	'aws-imds',
	'gcp-metadata',
	'azure-scheduled-events'
] as const;
export const SpotNoticeProtocol = z.enum(SPOT_NOTICE_PROTOCOLS);
export type SpotNoticeProtocol = z.infer<typeof SpotNoticeProtocol>;

/** A spot machine's provider said it's taking the machine back. */
export const SpotNotice = z.object({
	/** What the provider will do, as it says it: `terminate`, `stop`, `preempt`. */
	action: z.string().max(64),
	/** When, if it says; null when it doesn't (GCP). */
	at: z.iso.datetime().nullable(),
	/** When the watcher first saw it. */
	seenAt: z.iso.datetime()
});
export type SpotNotice = z.infer<typeof SpotNotice>;

/** An image pinned by digest, as a release names it: `ghcr.io/owner/tramline@sha256:…`. */
export const PINNED_IMAGE = z
	.string()
	.max(300)
	.regex(
		/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\.[a-z0-9-]+)*(?::\d+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/
	);

/** A release's version: `0.2.0`, or `0.3.0-rc.1`. */
export const RELEASE_VERSION = z
	.string()
	.max(64)
	.regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/);

export const DesiredControlPlaneUpdate = z.object({
	id: z.string().max(64),
	version: RELEASE_VERSION,
	/** The control plane's own container, which the agent replaces. */
	container: z.string().regex(/^[0-9a-f]{12,64}$/),
	web: PINNED_IMAGE,
	agent: PINNED_IMAGE
});
export type DesiredControlPlaneUpdate = z.infer<typeof DesiredControlPlaneUpdate>;

export const DesiredState = z.object({
	/** Hash of the document; the agent echoes it to long-poll for changes. */
	revision: z.string(),
	networks: z.array(z.string()),
	containers: z.array(DesiredContainer),
	builds: z.array(DesiredBuild),
	scans: z.array(DesiredScan).default([]),
	/** Volumes of deleted services and environments; the agent removes them once nothing uses them. */
	deletedVolumes: z.array(z.string()).default([]),
	backups: z.array(DesiredBackup).default([]),
	restores: z.array(DesiredRestore).default([]),
	drills: z.array(DesiredDrill).default([]),
	/** Volumes being copied to or from this node; absent when there are none. */
	transfers: z.array(DesiredTransfer).optional(),
	queries: z.array(DesiredQuery).default([]),
	bucketRequests: z.array(DesiredBucketRequest).default([]),
	/** null on a single-node install, or before the node has a mesh key. */
	mesh: DesiredMesh.nullable().default(null),
	tcpProxies: z.array(TcpProxy).default([]),
	/** Only sent when there are some. */
	portForwards: z.array(PortForward).optional(),
	tunnel: DesiredTunnel.nullable().default(null),
	/**
	 * The install's image registry; only sent to agents that can use it, when
	 * there's a mesh and a node hosts it.
	 */
	registry: DesiredRegistry.nullable().optional(),
	/**
	 * Update the agent itself: pull its image again and, if it changed, restart
	 * on the new one. Each request has its own ID, which the agent remembers,
	 * so it never runs one twice.
	 */
	agentUpdate: z.object({ id: z.string() }).nullable().default(null),
	/**
	 * Update the control plane to a release: only ever sent to the agent that
	 * Docker Compose runs next to it. The agent swaps the control plane's
	 * container for one on the release's image, keeping a copy of the database
	 * from just before, and goes back to the old one (and that copy) if the new
	 * one isn't healthy; then it updates itself to the release's agent.
	 */
	controlPlaneUpdate: DesiredControlPlaneUpdate.nullable().optional(),
	/**
	 * This is a spot machine: watch its metadata service for the provider's
	 * notice that it's taking the machine back, so its work can move first.
	 */
	spotNotice: SpotNoticeProtocol.nullable().optional(),
	/**
	 * Verified domains whose certificate the ingress gets, routed or not, and the
	 * containers that are given it as files. Only a domain's own service is ever
	 * listed with it, since the key comes along. Only sent when there are some.
	 */
	certificates: z
		.array(z.object({ host: z.string().max(253), containers: z.array(z.string()) }))
		.optional(),
	ingress: z.object({
		httpPort: z.number().int(),
		/** Serve HTTPS with automatic certificates (real domains only). */
		tls: z.boolean(),
		routes: z.array(IngressRoute),
		/**
		 * Proxies in front of the ingress (TRAMLINE_TRUSTED_PROXIES), whose
		 * X-Forwarded-For the access log believes. Absent: none.
		 */
		trustedProxies: z.array(z.string()).optional(),
		/**
		 * Domains that point here but get their certificate on another node, where
		 * their service is: only Let's Encrypt's check over plain HTTP goes there
		 * (`dial` is `host:port`). Only sent when there are some.
		 */
		challenges: z.array(z.object({ host: z.string().max(253), dial: z.string() })).optional(),
		/**
		 * Domains served through the Cloudflare tunnel, on the node running its
		 * connector: plain HTTP on `127.0.0.1:<port>`, where the connector (on the
		 * host's network) delivers them. Cloudflare terminates TLS.
		 */
		tunnel: z
			.object({ port: z.number().int(), routes: z.array(IngressRoute) })
			.nullable()
			.optional()
	})
});

export type DesiredState = z.infer<typeof DesiredState>;

export const CONTAINER_STATES = [
	'pulling',
	'starting',
	'running',
	'restarting',
	'exited',
	'error'
] as const;

export const ActualContainer = z.object({
	name: z.string(),
	deploymentId: z.string(),
	replica: z.number().int(),
	state: z.enum(CONTAINER_STATES),
	/** null when the deployment has no healthcheck, or it hasn't run yet. */
	healthy: z.boolean().nullable(),
	exitCode: z.number().int().nullable(),
	restartCount: z.number().int(),
	/** e.g. an image pull failure. */
	error: z.string().nullable(),
	startedAt: z.iso.datetime().nullable(),
	/** `repo@sha256:…` of the image the container runs, when the registry provided one. */
	imageDigest: z.string().nullable().optional()
});

export type ActualContainer = z.infer<typeof ActualContainer>;

export const BuildReport = z.object({
	deploymentId: z.string(),
	state: z.enum(['running', 'succeeded', 'failed']),
	/** Image ID (`sha256:…`) once built. */
	image: z.string().nullable(),
	/** The commit that was built. */
	commit: z.string().nullable(),
	error: z.string().nullable(),
	scan: ScanResult.nullable().optional()
});

export type BuildReport = z.infer<typeof BuildReport>;

/** What the agent observed; replaces the previous report for the node. */
/** Progress of a backup or restore; `size` is the uploaded size of a backup. */
export const JobReport = z.object({
	id: z.string(),
	state: z.enum(['running', 'succeeded', 'failed']),
	size: z.number().int().nullable().default(null),
	error: z.string().nullable().default(null),
	/** What a drill found, e.g. "Loaded 2 databases with 14 tables". */
	detail: z.string().nullable().default(null)
});

export type JobReport = z.infer<typeof JobReport>;

/**
 * Reading failed SSH logins from the node's auth log: `watching`; `unavailable`
 * when there's no auth.log or secure (a host that only keeps the systemd
 * journal); `off` when the agent can't run the watcher.
 */
export const SshWatch = z.enum(['watching', 'unavailable', 'off']);
export type SshWatch = z.infer<typeof SshWatch>;

export const Containment = z.object({
	state: z.enum(['active', 'starting', 'off', 'unsupported', 'error']),
	detail: z.string().max(500).nullable()
});
export type Containment = z.infer<typeof Containment>;

/**
 * What a service container tried that containment blocked: the cloud
 * metadata endpoint, a private range (the LAN, the mesh, another
 * environment), the host's own ports; or a scan, opening connections far
 * faster than an app would.
 */
export const SECURITY_KINDS = ['metadata', 'private', 'host', 'scan'] as const;
export const SecurityKind = z.enum(SECURITY_KINDS);
export type SecurityKind = z.infer<typeof SecurityKind>;

export const SecurityCount = z.object({
	container: z.string().max(128),
	deploymentId: z.string().max(64),
	kind: SecurityKind,
	/** Blocked packets; for a scan, new connections. */
	count: z.number().int().positive()
});
export type SecurityCount = z.infer<typeof SecurityCount>;

export const AgentReport = z.object({
	containers: z.array(ActualContainer).max(2000),
	builds: z.array(BuildReport).max(500).default([]),
	backups: z.array(JobReport).max(500).default([]),
	restores: z.array(JobReport).max(500).default([]),
	drills: z.array(JobReport).max(500).default([]),
	/** Volumes being copied to or from this node. Absent from older agents. */
	transfers: z.array(TransferReport).max(100).optional(),
	/** How the latest agent update went; `detail` says what changed. */
	agentUpdate: JobReport.nullable().optional(),
	/** How the latest control plane update went (the agent next to the control plane only). */
	controlPlaneUpdate: JobReport.nullable().optional(),
	/** Volumes this node's agent manages that exist on the node; absent when Docker can't be asked. */
	volumes: z.array(z.string().max(256)).max(2000).optional(),
	/** The desired revision the agent last converged to. */
	revision: z.string().max(128).nullable(),
	dockerError: z.string().max(1024).nullable().optional(),
	/**
	 * Whether service containers are contained: no metadata endpoint, LAN,
	 * mesh, other environments or host ports. Absent from older agents.
	 */
	containment: Containment.optional(),
	/** What service containers tried since the last report. */
	security: z.array(SecurityCount).max(1000).optional(),
	/** Whether failed SSH logins on the node are being read. Absent from older agents. */
	sshWatch: SshWatch.optional(),
	/** The provider's notice that it's taking this spot machine back, once one came. */
	spotNotice: SpotNotice.nullable().optional(),
	/** Self-hosted buckets' Garage containers on this node. Absent from older agents. */
	buckets: z.array(BucketReport).max(500).optional(),
	/** The certificates this node was asked for: when each runs out, or null while there's none. */
	certificates: z
		.array(z.object({ host: z.string().max(253), expiresAt: z.iso.datetime().nullable() }))
		.max(500)
		.optional()
});

export type AgentReport = z.infer<typeof AgentReport>;
/** A report before defaults are applied (e.g. `builds` may be omitted). */
export type AgentReportInput = z.input<typeof AgentReport>;

export const LogLine = z.object({
	deploymentId: z.string().max(128),
	/** ISO timestamp from Docker. */
	ts: z.string().max(64),
	stream: z.enum(['stdout', 'stderr', 'build', 'system']),
	line: z.string().max(32_768)
});

export type LogLine = z.infer<typeof LogLine>;

export const LogBatch = z.object({ lines: z.array(LogLine).max(5000) });
export type LogBatch = z.infer<typeof LogBatch>;

/** Longest path (with its query) and user agent an access entry keeps; the agent cuts longer ones. */
export const ACCESS_PATH_MAX = 1024;
export const ACCESS_AGENT_MAX = 256;

/**
 * Traffic coming in, as the agent read it from the ingress's and the TCP
 * proxies' logs. `client` is the visitor's address: the connecting address,
 * unless that is a trusted proxy (the tunnel connector, or one listed in
 * `ingress.trustedProxies`), in which case it is the address the proxy
 * passed on.
 */
export const AccessEntry = z.discriminatedUnion('kind', [
	/** One request the ingress served. */
	z.object({
		kind: z.literal('http'),
		ts: z.iso.datetime(),
		host: z.string().max(253),
		method: z.string().max(16),
		/** With the query string. */
		path: z.string().max(ACCESS_PATH_MAX + 16),
		status: z.number().int().min(0).max(999),
		durationMs: z.number().min(0),
		/** Response body bytes. */
		bytes: z.number().int().min(0),
		client: z.string().max(64),
		userAgent: z
			.string()
			.max(ACCESS_AGENT_MAX + 16)
			.nullable(),
		/** Came in through the Cloudflare tunnel. */
		tunnel: z.boolean()
	}),
	/** A failed SSH login on the node (one per connection), from its auth log. */
	z.object({
		kind: z.literal('ssh'),
		ts: z.iso.datetime(),
		client: z.string().max(64),
		/** The user name it tried; anything, including made-up ones. */
		user: z.string().max(64).nullable()
	}),
	/** One connection to a TCP proxy's public port. */
	z.object({
		kind: z.literal('tcp'),
		ts: z.iso.datetime(),
		port: z.number().int().min(1).max(65535),
		client: z.string().max(64),
		/** proxied: reached the database; refused: not on the allowlist; plaintext: didn't start TLS. */
		outcome: z.enum(['proxied', 'refused', 'plaintext']),
		durationMs: z.number().min(0),
		bytesIn: z.number().int().min(0),
		bytesOut: z.number().int().min(0)
	})
]);
export type AccessEntry = z.infer<typeof AccessEntry>;

export const AccessBatch = z.object({ entries: z.array(AccessEntry).max(5000) });
export type AccessBatch = z.infer<typeof AccessBatch>;

export const NodeSummary = z.object({
	id: z.string(),
	name: z.string(),
	status: z.enum(['online', 'offline', 'error']),
	/** Why the node can't run workloads, e.g. "Docker isn't running". */
	error: z.string().nullable(),
	lastSeenAt: z.iso.datetime().nullable(),
	hostname: z.string().nullable(),
	dockerVersion: z.string().nullable(),
	/** What its agent can do (`AGENT_FEATURES`); empty for agents from before they were reported. */
	features: z.array(z.string()),
	agent: z.object({
		/** e.g. a commit SHA for published images, or `0.1.0`. */
		version: z.string().nullable(),
		/** Short image ID, e.g. `3f2a9c1b7e04`, when it runs in a container. */
		image: z.string().nullable(),
		/** It can update itself; older agents need `install.sh --update` once. */
		canUpdate: z.boolean(),
		/** The latest update asked for, and how it went. */
		update: z
			.object({
				state: z.enum(['requested', 'running', 'succeeded', 'failed']),
				detail: z.string().nullable(),
				error: z.string().nullable(),
				requestedAt: z.iso.datetime(),
				finishedAt: z.iso.datetime().nullable(),
				/** Started by the install's regular check rather than by someone. */
				automatic: z.boolean()
			})
			.nullable()
	}),
	/** Which compute adapter manages it; `manual` for machines enrolled by hand. */
	adapter: z.string(),
	/** The adapter account that created it, which destroys it when it's removed. */
	account: z.object({ id: z.string(), name: z.string() }).nullable(),
	/** The node pool that created it, and destroys it when it's idle. */
	pool: z.object({ id: z.string(), name: z.string() }).nullable(),
	/**
	 * A spot machine: it takes only services that allow spot. `reclaimedAt` is
	 * when Tramline found its provider had taken it back; its work moves and
	 * it's removed once nothing is left on it.
	 */
	spot: z.boolean(),
	reclaimedAt: z.iso.datetime().nullable(),
	cpus: z.number().int().nullable(),
	memoryMb: z.number().int().nullable(),
	gpus: z.array(z.object({ model: z.string(), vramMb: z.number().int().nullable() })),
	/** Docker on the node can hand GPUs to containers. */
	gpuRuntime: z.boolean(),
	/** What the node's agent last said about containment; null for older agents. */
	containment: Containment.nullable(),
	/** Whether its failed SSH logins are read; null for older agents. */
	sshWatch: SshWatch.nullable(),
	/** GPUs held by the replicas placed here. */
	allocatedGpus: z.number().int(),
	/** Memory reserved by the replicas placed here (their requests, or else their limits). */
	allocatedMemoryMb: z.number().int(),
	/** CPU cores reserved by the replicas placed here. */
	allocatedCpus: z.number(),
	/** Live deployments placed on the node. */
	deployments: z.number().int(),
	/**
	 * What the machine costs a month in US dollars: `entered` by someone,
	 * from the `provider`'s price for its size, or null when neither says.
	 */
	cost: z.object({
		monthly: z.number().nullable(),
		source: z.enum(['entered', 'provider']).nullable(),
		/** US dollars it has cost so far this month (UTC), counted while Tramline runs. */
		spent: z.number()
	}),
	/** Takes no new deployments. */
	cordoned: z.boolean(),
	/** Its stateless deployments are moving elsewhere. */
	draining: z.boolean(),
	/** Serves every public domain, forwarding to other nodes over the mesh. */
	edge: z.boolean(),
	/** Hosts the install's image registry, which other nodes pull built images from. */
	registry: z.boolean(),
	/** What it does with builds from source (a pool's machines follow their pool). */
	builds: NodeBuilds,
	/**
	 * Who opens TCP 80 and 443 to it for that: `managed` when its adapter
	 * does, in the provider's firewall, as the edge switch flips; `manual`
	 * when the person does, on their router or firewall.
	 */
	edgePorts: z.enum(['managed', 'manual']),
	/**
	 * Services' public ports in front of the machine. `managed` when its
	 * adapter opens them in the provider's firewall, a few seconds after a
	 * deploy: `open` are those it let through, and `error` says why the last
	 * change failed (it's tried again). `manual` when the person opens them,
	 * on their router or firewall.
	 */
	publicPorts: z.object({
		by: z.enum(['managed', 'manual']),
		open: z.array(z.number()),
		error: z.string().nullable()
	}),
	/** Its disk, as its agent last measured it (MB); null before it has. */
	disk: z.object({ usedMb: z.number(), totalMb: z.number() }).nullable(),
	/**
	 * Who grows its disk: `managed` when its adapter can from Tramline
	 * (`POST /nodes/:id/disk`), `manual` when the person does, with their provider.
	 */
	diskResize: z.enum(['managed', 'manual']),
	/**
	 * Who restarts its machine: `managed` when its adapter can from Tramline
	 * (`POST /nodes/:id/restart`), `manual` when the person does, with their provider.
	 */
	restart: z.enum(['managed', 'manual']),
	/**
	 * Whether Tramline can change the machine's size: `managed` on a machine
	 * its adapter can resize; `replace` on one an adapter created but can't
	 * resize (a spot or pool machine, a GPU one, or a provider without it),
	 * which takes a new node of the size wanted; `manual` for one enrolled by
	 * hand.
	 */
	resize: z.enum(['managed', 'replace', 'manual']),
	/**
	 * A restart or resize asked for from Tramline: `working` while the
	 * provider is asked, `waiting` until the machine is back (its agent
	 * connects again), or `failed`, with why. null once it's back, or when
	 * none was asked for. `offer` is the size a resize moves it to.
	 */
	machineAction: z
		.object({
			kind: z.enum(['restart', 'resize']),
			state: z.enum(['working', 'waiting', 'failed']),
			error: z.string().nullable(),
			requestedAt: z.iso.datetime(),
			offer: z.string().nullable()
		})
		.nullable(),
	/**
	 * What its agent reported that isn't believed until an install admin
	 * confirms it: more CPUs, memory or GPUs than it enrolled with, or a new
	 * WireGuard key. Either can mean its node token was stolen.
	 */
	unconfirmed: z
		.object({
			cpus: z.number().int().nullable(),
			memoryMb: z.number().int().nullable(),
			gpus: z.number().int().nullable(),
			/** It sent a new WireGuard key; the mesh still uses the old one. */
			meshKey: z.boolean(),
			at: z.iso.datetime()
		})
		.nullable(),
	mesh: z
		.object({
			address: z.string(),
			/** `host:port`, or null behind NAT. */
			endpoint: z.string().nullable(),
			/** Nodes this one can't reach directly, and none relays for. */
			unreachable: z.array(z.string()),
			/** Peers reached through another node: their name, and the relay's. */
			relayed: z.array(z.object({ node: z.string(), via: z.string() }))
		})
		.nullable(),
	createdAt: z.iso.datetime()
});

export type NodeSummary = z.infer<typeof NodeSummary>;

export const NODE_NAME = z
	.string()
	.trim()
	.min(1)
	.max(40)
	.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, {
		message: 'Use lowercase letters, numbers and dashes'
	});

export const CreateJoinToken = z
	.object({
		name: NODE_NAME,
		/** Enroll it cordoned, to look it over before it takes deployments. */
		cordoned: z.boolean().default(false)
	})
	.strict();
export type CreateJoinToken = z.input<typeof CreateJoinToken>;

/** A one-time token for enrolling a machine as a node. Shown once. */
export const CreatedJoinToken = z.object({
	name: z.string(),
	token: z.string(),
	expiresAt: z.iso.datetime(),
	/** Ready to paste into a shell on the new machine. */
	command: z.string()
});
export type CreatedJoinToken = z.infer<typeof CreatedJoinToken>;

/**
 * A node's replaced token. `join` enrolls the machine again as the same node
 * (shown once); the local node has none, as its agent picks its new token up
 * by itself.
 */
export const ReplacedNodeToken = z.object({
	name: z.string(),
	join: CreatedJoinToken.nullable()
});
export type ReplacedNodeToken = z.infer<typeof ReplacedNodeToken>;

/** Grows the disk of a machine an adapter created; it restarts to use the room. */
export const ResizeNodeDisk = z.object({ sizeGb: z.number().int().min(10).max(16_384) }).strict();
export type ResizeNodeDisk = z.infer<typeof ResizeNodeDisk>;

export const UpdateNode = z
	.object({
		cordoned: z.boolean(),
		edge: z.boolean(),
		/** Where other nodes reach this one's mesh, `host:port` (UDP); null behind NAT. */
		meshEndpoint: MESH_ENDPOINT.nullable(),
		/** What the machine costs a month in US dollars; null goes back to the provider's price. */
		monthlyCost: z.number().min(0).max(1_000_000).nullable(),
		/**
		 * Host the image registry here instead. Its images aren't copied over:
		 * a service whose image was only there builds again when it moves.
		 */
		registry: z.literal(true),
		/**
		 * What it does with builds: `only` makes it a build machine, `never`
		 * leaves building to other nodes. Set a pool's on the pool.
		 */
		builds: NodeBuilds
	})
	.partial()
	.strict();
export type UpdateNode = z.infer<typeof UpdateNode>;

/** What draining did: deployments moved, and those that stay with their volume. */
/** Draining a node; with `moveTo`, the services it can't simply redeploy elsewhere (data, a pin) move there. */
export const DrainNode = z.object({ moveTo: z.string().optional() }).strict();
export type DrainNode = z.infer<typeof DrainNode>;

export const DrainResult = z.object({
	moved: z.number().int(),
	kept: z.array(z.object({ deploymentId: z.string(), service: z.string() })),
	/** With `moveTo`: the moves started for what was kept, and why any couldn't start. */
	moves: z.array(Move).optional(),
	problems: z.array(z.string()).optional()
});
export type DrainResult = z.infer<typeof DrainResult>;

/** The agent trades a join token for its own node token, once. */
export const AgentJoin = z.object({ token: z.string().min(1).max(200), hello: AgentHello });
export type AgentJoin = z.infer<typeof AgentJoin>;

export const AgentJoined = z.object({ nodeId: z.string(), name: z.string(), token: z.string() });
export type AgentJoined = z.infer<typeof AgentJoined>;
