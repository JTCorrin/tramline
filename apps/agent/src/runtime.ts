/**
 * The slice of a container engine the agent needs. `DockerRuntime` implements
 * it against the Docker API; tests use an in-memory fake.
 */
export interface ContainerRuntime {
	version(): Promise<string>;
	/** Docker has the NVIDIA runtime, so containers can be given GPUs. */
	gpuRuntime(): Promise<boolean>;
	ensureNetwork(name: string): Promise<void>;
	/** Containers carrying the `tramline.managed` label. */
	list(): Promise<ManagedContainer[]>;
	hasImage(image: string): Promise<boolean>;
	/** Pulls an image, signing in to its registry with `auth` when given. */
	pull(image: string, auth?: RegistryAuth): Promise<void>;
	/**
	 * Tags a local image as `repository:tag` and pushes it, signing in with
	 * `auth`. Returns the digest the registry gave it (`sha256:…`).
	 */
	push(image: string, repository: string, tag: string, auth: RegistryAuth): Promise<string>;
	/** Creates and starts a container. */
	run(spec: RunSpec): Promise<void>;
	/** Force-removes a container; missing containers are ignored. */
	remove(name: string): Promise<void>;
	/** Asks a container to stop (SIGTERM), killing it after `timeoutSeconds`; missing containers are ignored. */
	stop(name: string, timeoutSeconds: number): Promise<void>;
	/** Creates a named volume with these labels unless it exists. */
	ensureVolume(name: string, labels: Record<string, string>): Promise<void>;
	/** Volumes carrying the `tramline.managed` label. */
	listVolumes(): Promise<{ name: string; labels: Record<string, string> }[]>;
	/** Removes a volume; false when a container still uses it. Missing volumes count as removed. */
	removeVolume(name: string): Promise<boolean>;
	connect(container: string, network: string): Promise<void>;
	/** A container's IPv4 address on each network it is attached to. */
	/**
	 * The user ID a container runs as, or null when Docker can't say. It's read
	 * from outside: nothing in the container's image runs, so it can't get in the way.
	 */
	user(container: string): Promise<number | null>;
	addresses(container: string): Promise<Record<string, string>>;
	/** A network's IPv4 subnet, e.g. `172.18.0.0/16`; null when it doesn't exist. */
	networkSubnet(name: string): Promise<string | null>;
	/** A network's IPv4 gateway, which is the host itself on that network; null when it has none. */
	networkGateway(name: string): Promise<string | null>;
	exec(container: string, cmd: string[]): Promise<{ exitCode: number; output: string }>;
	/**
	 * Runs a command and streams its output. `env` is given to that process only
	 * (never stored on the container), which is how build secrets are passed.
	 * With `stdout` set, standard output is piped there instead of `onLine`.
	 */
	execStream(container: string, cmd: string[], options: ExecStreamOptions): Promise<number>;
	/** CPU architecture of the Docker host, e.g. `aarch64` or `x86_64`. */
	arch(): Promise<string>;
	/** Writes a file into a container. */
	putFile(container: string, path: string, content: Buffer, mode: number): Promise<void>;
	/** Extracts a tar archive (plain or gzip-compressed) into a directory of a container. */
	putArchive(container: string, path: string, archive: NodeJS.ReadableStream): Promise<void>;
	/** Loads an image tarball (`docker save` format). */
	loadImage(tarball: NodeJS.ReadableStream): Promise<void>;
	/** `repo@sha256:…` the registry gave a pulled image, or null (e.g. for locally built images). */
	repoDigest(reference: string): Promise<string | null>;
	/** Image ID (`sha256:…`) for a reference, or null when missing. */
	imageId(reference: string): Promise<string | null>;
	/** The names an image is tagged with, e.g. `ghcr.io/acme/agent:latest`; none for an unknown one. */
	imageTags(id: string): Promise<string[]>;
	/**
	 * Images whose repository is `repository`, newest first, with every name
	 * they go by: tags, and `repo@sha256:…` digests from registries.
	 */
	listImages(
		repository: string
	): Promise<{ id: string; tags: string[]; digests: string[]; created: number }[]>;
	/**
	 * Removes an image by ID, or one of its names (the image goes with its last
	 * name); images in use are left alone.
	 */
	removeImage(id: string): Promise<void>;
	/** Whether the kernel killed a process in this container for running out of memory. */
	oomKilled(name: string): Promise<boolean>;
	/** A running container's resource counters, or null when it isn't running. */
	stats(name: string): Promise<ContainerStats | null>;
	/** Follows a container's logs from `since` (epoch seconds) until it stops. Returns a cancel function. */
	logs(name: string, since: number, onLine: OnLogLine, onEnd: () => void): () => void;
}

/** Credentials for one registry, as Docker takes them. */
export interface RegistryAuth {
	username: string;
	password: string;
	/** e.g. `127.0.0.1:19500`. */
	serveraddress: string;
}

/** Counters that only grow while a container runs, except memory, which is current. */
export interface ContainerStats {
	/** CPU time used, in nanoseconds. */
	cpuNs: number;
	/** Memory in use, page cache that can be reclaimed left out. */
	memoryBytes: number;
	/** Docker's memory limit; without one this is the host's memory. */
	memoryLimitBytes: number;
	rxBytes: number;
	txBytes: number;
}

export type OnLogLine = (stream: 'stdout' | 'stderr', ts: string, line: string) => void;

export interface ExecStreamOptions {
	env?: Record<string, string>;
	onLine: (stream: 'stdout' | 'stderr', line: string) => void;
	stdout?: NodeJS.WritableStream;
}

export interface ManagedContainer {
	name: string;
	labels: Record<string, string>;
	networks: string[];
	/** Its address on each of them, when listing says (empty where it has none). */
	addresses?: Record<string, string>;
	status: 'created' | 'running' | 'restarting' | 'exited' | 'dead' | 'paused' | 'removing';
	exitCode: number | null;
	restartCount: number;
	startedAt: string | null;
	/** `repo@sha256:…` of the container's image, when the registry provided one. */
	imageDigest?: string | null;
	/** The ID of the image it runs (`sha256:…`). */
	imageId?: string;
	/** The named volumes it mounts. */
	volumes?: string[];
	/** The host ports it publishes. */
	ports?: number[];
}

export interface RunSpec {
	name: string;
	image: string;
	cmd?: string[];
	env: Record<string, string>;
	labels: Record<string, string>;
	network: string;
	aliases: string[];
	restart: { name: 'no' | 'always' | 'on-failure'; maxRetries: number };
	/** `hostIp` limits who can connect, e.g. `127.0.0.1` for this host only. */
	ports?: { container: number; host: number; protocol?: 'tcp' | 'udp'; hostIp?: string }[];
	/** Namespaced kernel settings, e.g. IP forwarding inside the mesh container. */
	sysctls?: Record<string, string>;
	/** Written into the container before it starts (absolute paths), e.g. a TLS key. */
	files?: ContainerFile[];
	binds?: string[];
	/** Docker removes the container once it exits. */
	autoRemove?: boolean;
	/** Named Docker volumes. */
	volumes?: { name: string; target: string; readOnly?: boolean }[];
	/** NVIDIA GPUs (by index) the container gets, through the container toolkit. */
	gpus?: string[];
	security: SecurityOptions;
}

export interface ContainerFile {
	path: string;
	content: Buffer;
	mode: number;
	/** Owner, e.g. 999 for the postgres user in the official image. */
	uid?: number;
	gid?: number;
}

export interface SecurityOptions {
	/** Linux capabilities to keep (everything else is dropped), or Docker's default set. */
	capabilities: string[] | 'docker-default';
	pidsLimit: number;
	memoryMb: number | null;
	readOnlyRootFilesystem: boolean;
	/** Defaults to true. Only the rootless builder turns it off (its user namespace setup needs setuid helpers). */
	noNewPrivileges?: boolean;
	/**
	 * Run a minimal init as PID 1 (Docker's `--init`): it forwards stop signals to
	 * the app and reaps zombie processes, so `sh -c` commands shut down cleanly.
	 */
	init?: boolean;
	/** Defaults to false. Only the rootless builder needs Docker's seccomp and AppArmor profiles relaxed. */
	unconfined?: boolean;
	/**
	 * Defaults to false. Leaves /proc unmasked (Docker's `systempaths=unconfined`),
	 * which rootless BuildKit's process sandbox needs to mount a fresh /proc for each step.
	 */
	unmaskSystemPaths?: boolean;
}

export const LABELS = {
	managed: 'tramline.managed',
	/** The node whose agent owns the container; agents never touch other nodes' containers. */
	node: 'tramline.node',
	role: 'tramline.role',
	/** Built images record the service they belong to, for garbage collection. */
	service: 'tramline.service',
	spec: 'tramline.spec',
	deployment: 'tramline.deployment',
	/** Set on workloads with a volume: they get longer to shut down cleanly. */
	stateful: 'tramline.stateful',
	replica: 'tramline.replica',
	/** The host ports a workload publishes to some addresses only (JSON), for the firewall. */
	limitedPorts: 'tramline.limited-ports'
} as const;
