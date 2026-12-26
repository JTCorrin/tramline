import type { DesiredContainer, DesiredState, SpotNoticeProtocol } from '@tramline/contracts';
import { LABELS, type ContainerRuntime, type ManagedContainer, type RunSpec } from '../runtime';
import { hash } from '../spec';
import { spotWatchName } from '../spotwatch';
import { TUNNEL_IMAGE } from '../pins';
import { HOST_LOG_DIR, sshWatchName } from '../sshwatch';
import type { Certificate } from '../tls';

/** Where a database finds its TLS certificate and key. */
export const TLS_DIR = '/etc/tramline/tls';

/**
 * Gives a database its TLS certificate (one per service, kept on this
 * node) and starts it with TLS on. The spec hash doesn't change, since
 * the certificate is the node's business.
 */
export function withTls(
	spec: RunSpec,
	container: DesiredContainer,
	certificates?: (id: string, names: string[]) => Certificate
): RunSpec {
	if (!container.tls) return spec;
	if (!certificates) throw new Error('This agent cannot create TLS certificates');
	const { cert, key } = certificates(
		`${container.environmentId}-${container.serviceId}`,
		container.tls.names
	);
	// the official image runs Postgres as uid 999; its key must be that user's alone
	const owner = { uid: 999, gid: 999 };
	return {
		...spec,
		// a start command set by the user wins; they can add the same flags
		cmd: spec.cmd ?? [
			'postgres',
			'-c',
			'ssl=on',
			'-c',
			`ssl_cert_file=${TLS_DIR}/server.crt`,
			'-c',
			`ssl_key_file=${TLS_DIR}/server.key`
		],
		files: [
			...(spec.files ?? []),
			{ path: `${TLS_DIR}/server.crt`, content: Buffer.from(cert), mode: 0o644, ...owner },
			{ path: `${TLS_DIR}/server.key`, content: Buffer.from(key), mode: 0o600, ...owner }
		]
	};
}

/**
 * One container per TCP proxy, each publishing its own edge port, so
 * adding or changing one never interrupts another.
 */
export async function ensureTcpProxies(
	runtime: ContainerRuntime,
	nodeId: string,
	agentImage: string | undefined,
	desired: DesiredState,
	existing: ManagedContainer[]
): Promise<void> {
	const wanted = new Map(
		(agentImage ? (desired.tcpProxies ?? []) : []).map((proxy) => {
			const spec: RunSpec = {
				name: proxy.name,
				image: agentImage!,
				cmd: [
					'proxy',
					JSON.stringify({
						listen: proxy.port,
						target: proxy.target,
						allow: proxy.allow,
						protocol: proxy.protocol
					})
				],
				env: {},
				network: proxy.network,
				aliases: [],
				restart: { name: 'always', maxRetries: 0 },
				ports: [{ container: proxy.port, host: proxy.port }],
				security: {
					capabilities: [],
					pidsLimit: 128,
					memoryMb: 128,
					readOnlyRootFilesystem: true
				},
				labels: {
					[LABELS.managed]: 'true',
					[LABELS.node]: nodeId,
					[LABELS.role]: 'tcp-proxy',
					[LABELS.spec]: hash({ proxy, image: agentImage })
				}
			};
			return [proxy.name, spec];
		})
	);
	await ensureAll(runtime, 'tcp-proxy', wanted, existing);
}

/** One container per service whose public ports open here while it runs on another node. */
export async function ensurePortForwards(
	runtime: ContainerRuntime,
	nodeId: string,
	agentImage: string | undefined,
	desired: DesiredState,
	existing: ManagedContainer[]
): Promise<void> {
	const wanted = new Map(
		(agentImage ? (desired.portForwards ?? []) : []).map((forward) => {
			const spec: RunSpec = {
				name: forward.name,
				image: agentImage!,
				cmd: ['forward', JSON.stringify({ host: forward.host, ports: forward.ports })],
				env: {},
				network: forward.network,
				aliases: [],
				restart: { name: 'always', maxRetries: 0 },
				// IPv4 only: Docker relays IPv6 itself, which would hide the client's address
				ports: forward.ports.map((p) => ({ container: p.port, host: p.port, hostIp: '0.0.0.0' })),
				security: {
					capabilities: forward.ports.some((p) => p.port < 1024) ? ['NET_BIND_SERVICE'] : [],
					pidsLimit: 128,
					memoryMb: 192,
					readOnlyRootFilesystem: true
				},
				labels: {
					[LABELS.managed]: 'true',
					[LABELS.node]: nodeId,
					[LABELS.role]: 'port-forward',
					[LABELS.spec]: hash({ forward, image: agentImage })
				}
			};
			return [forward.name, spec];
		})
	);
	await ensureAll(runtime, 'port-forward', wanted, existing);
}

/** Runs exactly the wanted containers of one role: others go first, as they may hold a port. */
async function ensureAll(
	runtime: ContainerRuntime,
	role: string,
	wanted: Map<string, RunSpec>,
	existing: ManagedContainer[]
) {
	const current = existing.filter((c) => c.labels[LABELS.role] === role);
	for (const container of current) {
		if (wanted.get(container.name)?.labels[LABELS.spec] !== container.labels[LABELS.spec]) {
			await runtime.remove(container.name);
		}
	}
	const present = new Set(
		current
			.filter((c) => wanted.get(c.name)?.labels[LABELS.spec] === c.labels[LABELS.spec])
			.map((c) => c.name)
	);
	for (const [name, spec] of wanted) {
		if (present.has(name)) continue;
		if (!(await runtime.hasImage(spec.image))) await runtime.pull(spec.image);
		try {
			await runtime.run(spec);
		} catch (error) {
			// Docker keeps a container it couldn't start (its port is still taken, say), which
			// would pass for a running one next time
			await runtime.remove(name).catch(() => {});
			throw error;
		}
	}
}

/**
 * The SSH watcher: the agent's image in sshwatch mode, with the host's
 * /var/log read-only, no network, no capabilities and a read-only root.
 */
export async function ensureSshWatch(
	runtime: ContainerRuntime,
	nodeId: string,
	image: string | undefined,
	existing: ManagedContainer[],
	log: (message: string) => void
): Promise<void> {
	const name = sshWatchName(nodeId);
	const current = existing.find((c) => c.labels[LABELS.role] === 'sshwatch');
	const label = image ? hash({ image, mode: 'sshwatch' }) : null;
	if (current && current.labels[LABELS.spec] === label) return;
	if (current) await runtime.remove(current.name);
	if (!image) return;
	if (!(await runtime.hasImage(image))) await runtime.pull(image);
	await runtime.run({
		name,
		image,
		cmd: ['sshwatch'],
		env: {},
		network: 'none',
		aliases: [],
		restart: { name: 'always', maxRetries: 0 },
		binds: [`/var/log:${HOST_LOG_DIR}:ro`],
		security: {
			capabilities: [],
			pidsLimit: 32,
			memoryMb: 64,
			readOnlyRootFilesystem: true
		},
		labels: {
			[LABELS.managed]: 'true',
			[LABELS.node]: nodeId,
			[LABELS.role]: 'sshwatch',
			[LABELS.spec]: label!
		}
	});
	log(`started the SSH watcher ${name}`);
}

/**
 * The spot watcher, on a spot machine: the agent's image in spotwatch mode,
 * on the host's network so it reaches the metadata service, with nothing
 * mounted, no capabilities and a read-only root.
 */
export async function ensureSpotWatch(
	runtime: ContainerRuntime,
	nodeId: string,
	image: string | undefined,
	protocol: SpotNoticeProtocol | null,
	existing: ManagedContainer[],
	log: (message: string) => void
): Promise<void> {
	const name = spotWatchName(nodeId);
	const current = existing.find((c) => c.labels[LABELS.role] === 'spotwatch');
	const label = image && protocol ? hash({ image, protocol, mode: 'spotwatch' }) : null;
	if (current && current.labels[LABELS.spec] === label) return;
	if (current) await runtime.remove(current.name);
	if (!label) return;
	if (!(await runtime.hasImage(image!))) await runtime.pull(image!);
	await runtime.run({
		name,
		image: image!,
		cmd: ['spotwatch', protocol!],
		env: {},
		network: 'host',
		aliases: [],
		restart: { name: 'always', maxRetries: 0 },
		binds: [],
		security: {
			capabilities: [],
			pidsLimit: 32,
			memoryMb: 64,
			readOnlyRootFilesystem: true
		},
		labels: {
			[LABELS.managed]: 'true',
			[LABELS.node]: nodeId,
			[LABELS.role]: 'spotwatch',
			[LABELS.spec]: label
		}
	});
	log(`started the spot watcher ${name} (${protocol})`);
}

/**
 * The install's tunnel connector, when this node was chosen to run it. It
 * uses the host's network, so it reaches the control plane at the same
 * address as a browser on this machine would.
 */
export async function ensureTunnel(
	runtime: ContainerRuntime,
	nodeId: string,
	desired: DesiredState,
	existing: ManagedContainer[],
	log: (message: string) => void
): Promise<void> {
	const tunnel = desired.tunnel ?? null;
	const spec: RunSpec | null = tunnel && {
		name: tunnel.name,
		image: TUNNEL_IMAGE,
		cmd: ['tunnel', '--no-autoupdate', 'run'],
		// cloudflared reads it from the environment, which keeps it out of the process list
		env: { TUNNEL_TOKEN: tunnel.token },
		network: 'host',
		aliases: [],
		restart: { name: 'always', maxRetries: 0 },
		security: {
			capabilities: [],
			pidsLimit: 256,
			memoryMb: 256,
			readOnlyRootFilesystem: true
		},
		labels: {
			[LABELS.managed]: 'true',
			[LABELS.node]: nodeId,
			[LABELS.role]: 'tunnel',
			[LABELS.spec]: hash({ ...tunnel, image: TUNNEL_IMAGE })
		}
	};
	for (const container of existing.filter((c) => c.labels[LABELS.role] === 'tunnel')) {
		if (
			spec &&
			container.name === spec.name &&
			container.labels[LABELS.spec] === spec.labels[LABELS.spec]
		) {
			return;
		}
		log(`removing ${container.name}`);
		await runtime.remove(container.name);
	}
	if (!spec) return;
	if (!(await runtime.hasImage(spec.image))) await runtime.pull(spec.image);
	await runtime.run(spec);
	log(`started the tunnel connector ${spec.name}`);
}
