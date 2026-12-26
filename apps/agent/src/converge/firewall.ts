import type {
	Containment,
	DesiredContainer,
	DesiredState,
	SecurityCount,
	SecurityKind
} from '@tramline/contracts';
import { ingressName } from '../caddy';
import {
	FIREWALL_CONFIG_PATH,
	FIREWALL_STATUS_PATH,
	firewallName,
	portKey,
	type ContainerCounters,
	type FirewallConfig,
	type FirewallStatus,
	type LimitedPort
} from '../firewall';
import { meshContainerName, meshNetworkName } from '../mesh';
import { LABELS, type ContainerRuntime, type ManagedContainer, type RunSpec } from '../runtime';
import { hash, limitedPorts } from '../spec';

/**
 * New connections a minute past which a container counts as scanning: far
 * more than an app opens, even a busy one with no connection reuse.
 */
export const SCAN_CONNECTIONS_PER_MINUTE = 600;

/**
 * Manages the host-networked containment firewall container, reads its status
 * periodically, and converts iptables counter deltas into security events.
 */
export class FirewallController {
	containment: Containment = { state: 'starting', detail: null };

	#applied: string | null = null;
	#asked = 0;
	#asking: Promise<void> | null = null;
	#counters: {
		generation: string | undefined;
		at: number;
		counters: Record<string, ContainerCounters>;
	} | null = null;
	#security = new Map<string, SecurityCount>();
	#last: [nodeId: string, image: string | undefined, desired: DesiredState] | null = null;
	#queue: Promise<void> = Promise.resolve();

	constructor(
		private runtime: ContainerRuntime,
		private now: () => number
	) {}

	/** Waits for a status read in progress (tests). */
	settled() {
		return this.#asking ?? Promise.resolve();
	}

	/** What containers tried since the last report; reporting it clears it. */
	takeSecurity(): SecurityCount[] {
		const all = [...this.#security.values()];
		this.#security.clear();
		return all;
	}

	/** Brings the firewall in line with `desired`, one call at a time. */
	ensure(nodeId: string, image: string | undefined, desired: DesiredState): Promise<void> {
		this.#last = [nodeId, image, desired];
		const next = this.#queue.then(() => this.#ensure(nodeId, image, desired));
		this.#queue = next.catch(() => {});
		return next;
	}

	/** Again, for a builder that came or went between two passes. */
	async refresh() {
		if (this.#last) await this.ensure(...this.#last);
	}

	/**
	 * Waits until a builder that just started is contained. Returns why it
	 * isn't, where the node can't contain anything (which its page warns about).
	 */
	async contained(container: string, timeoutMs = 30_000): Promise<string | null> {
		await this.refresh();
		if (!this.#last?.[1]) return this.containment.detail;
		const [nodeId] = this.#last;
		const ips = Object.values(await this.runtime.addresses(container));
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const status = await this.#read(firewallName(nodeId));
			if (status && status.state !== 'active') return status.detail;
			if (ips.length && ips.every((ip) => status?.builders?.includes(ip))) return null;
			if (Date.now() > deadline) return "the node's firewall didn't answer in time";
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}

	/**
	 * Waits until the firewall limits these public ports to who may connect.
	 * Returns why it doesn't, in which case nothing may listen on them.
	 */
	async limits(ports: LimitedPort[], timeoutMs = 30_000): Promise<string | null> {
		if (!ports.length) return null;
		if (!this.#last?.[1]) return 'containment is off on this node (TRAMLINE_CONTAINMENT=off)';
		const [nodeId] = this.#last;
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const status = await this.#read(firewallName(nodeId));
			if (status && status.state !== 'active') return status.detail ?? "its firewall isn't working";
			if (status && ports.every((p) => status.ports?.includes(portKey(p)))) return null;
			if (Date.now() > deadline) return "the node's firewall didn't answer in time";
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}

	async #ensure(nodeId: string, image: string | undefined, desired: DesiredState): Promise<void> {
		const name = firewallName(nodeId);
		if (!image) {
			this.containment = {
				state: 'off',
				detail: 'TRAMLINE_CONTAINMENT=off, so service containers can reach the LAN and the host'
			};
			return;
		}
		const subnets = async (networks: string[]) =>
			(await Promise.all(networks.map((n) => this.runtime.networkSubnet(n)))).filter(
				(s): s is string => !!s
			);
		const containers = await this.runtime.list();
		const listed = new Map(containers.map((c) => [c.name, c.addresses]));
		const addresses = async (container: string): Promise<Record<string, string>> =>
			listed.get(container) ?? (await this.runtime.addresses(container).catch(() => ({})));
		// the mesh network only carries Tramline's own containers: links, the ingress and the mesh
		const environments = desired.networks.filter((n) => n !== meshNetworkName(nodeId));
		const onNetworks = async (container: string) =>
			Object.entries(await addresses(container))
				.filter(([network]) => environments.includes(network))
				.map(([, ip]) => ip);
		// each running service container's address on its network, to count and to open for
		const placed = (
			await Promise.all(
				desired.containers.map(async (c) => ({ c, ip: (await addresses(c.name))[c.network] }))
			)
		).filter((p): p is { c: DesiredContainer; ip: string } => !!p.ip);
		const builders = (
			await Promise.all(
				containers
					.filter((c) => c.labels[LABELS.role] === 'build-job')
					.filter((c) => c.labels[LABELS.node] === nodeId)
					.map(async (c) => Object.values(await addresses(c.name)))
			)
		).flat();
		const ports = this.#ports(nodeId, desired, containers);
		const config: FirewallConfig = {
			workloads: await subnets(environments),
			// other containers on the host may share this one with builders
			metadataOnly: await subnets(['bridge']),
			...(builders.length ? { builders: builders.sort() } : {}),
			exempt: [
				...(await onNetworks(ingressName(nodeId))),
				...(await onNetworks(meshContainerName(nodeId)))
			].sort(),
			allow: placed
				.filter(({ c }) => c.privateNetworks?.length)
				.map(({ c, ip }) => ({ source: ip, destinations: c.privateNetworks! })),
			...(ports.length ? { ports } : {}),
			containers: placed.map(({ c, ip }) => ({ name: c.name, ip }))
		};

		const current = containers.find((c) => c.name === name);
		const spec: RunSpec = {
			name,
			image,
			cmd: ['firewall'],
			env: {},
			network: 'host',
			aliases: [],
			restart: { name: 'always', maxRetries: 0 },
			security: {
				capabilities: ['NET_ADMIN', 'NET_RAW'],
				pidsLimit: 64,
				memoryMb: 128,
				// iptables keeps a lock file under /run
				readOnlyRootFilesystem: false
			},
			labels: {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'firewall',
				[LABELS.spec]: hash({ image, mode: 'firewall' })
			}
		};
		if (current && current.labels[LABELS.spec] !== spec.labels[LABELS.spec]) {
			await this.runtime.remove(name);
		}
		if (!current || current.labels[LABELS.spec] !== spec.labels[LABELS.spec]) {
			if (!(await this.runtime.hasImage(image))) await this.runtime.pull(image);
			await this.runtime.run(spec);
			this.#applied = null;
		}
		const text = JSON.stringify(config);
		if (text !== this.#applied) {
			await this.runtime.putFile(name, FIREWALL_CONFIG_PATH, Buffer.from(text), 0o600);
			this.#applied = text;
		}
		// what it said last, now and then; never in the way of converging
		if (this.now() - this.#asked > 10_000 || this.containment.state === 'starting') {
			this.#asked = this.now();
			void this.#ask(name, new Map(desired.containers.map((c) => [c.name, c.deploymentId])));
		}
	}

	/**
	 * Every limited port: the desired containers', and those of containers that
	 * are on their way out, which still listen until they're removed.
	 */
	#ports(nodeId: string, desired: DesiredState, containers: ManagedContainer[]): LimitedPort[] {
		const ports = new Map<number, LimitedPort>();
		for (const c of containers) {
			const label = c.labels[LABELS.limitedPorts];
			if (c.labels[LABELS.node] !== nodeId || !label) continue;
			for (const p of JSON.parse(label) as LimitedPort[]) ports.set(p.port, p);
		}
		// a port that's open to anyone now stays limited until the old container is gone
		for (const c of desired.containers) for (const p of limitedPorts(c)) ports.set(p.port, p);
		return [...ports.values()].sort((a, b) => a.port - b.port);
	}

	/** The firewall's status file, or null if it hasn't one yet or doesn't answer. */
	async #read(name: string): Promise<FirewallStatus | null> {
		const read = this.runtime.exec(name, ['cat', FIREWALL_STATUS_PATH]).catch(() => null);
		const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000).unref());
		const said = await Promise.race([read, timeout]);
		try {
			return said?.exitCode === 0 ? (JSON.parse(said.output) as FirewallStatus) : null;
		} catch {
			return null; // not written yet
		}
	}

	/** Reads the firewall's status file, one read at a time and never for long. */
	#ask(name: string, deployments: Map<string, string>) {
		if (this.#asking) return this.#asking;
		this.#asking = this.#read(name)
			.then((status) => {
				if (status) {
					this.containment = { state: status.state, detail: status.detail };
					this.#count(status, deployments);
				}
			})
			.catch(() => {})
			.finally(() => (this.#asking = null));
		return this.#asking;
	}

	/**
	 * Turns the firewall's counters into what each container tried since the
	 * last look: blocked packets by kind, and a scan when it opened
	 * connections faster than any ordinary app.
	 */
	#count(status: FirewallStatus, deployments: Map<string, string>) {
		const last = this.#counters;
		const now = this.now();
		this.#counters = { generation: status.generation, at: now, counters: status.counters ?? {} };
		if (!status.counters || !last) return;
		// rules replaced since: their counters started again from zero
		const fresh = last.generation !== status.generation;
		const minutes = Math.max((now - last.at) / 60_000, 1 / 6);
		for (const [container, counts] of Object.entries(status.counters)) {
			const deploymentId = deployments.get(container);
			if (!deploymentId) continue;
			const before = fresh ? undefined : last.counters[container];
			const delta = (kind: keyof ContainerCounters) =>
				Math.max(counts[kind] - (before?.[kind] ?? 0), 0);
			const add = (kind: SecurityKind, count: number) => {
				if (count <= 0) return;
				const key = `${container}:${kind}`;
				const pending = this.#security.get(key);
				if (pending) pending.count += count;
				else this.#security.set(key, { container, deploymentId, kind, count });
			};
			add('metadata', delta('metadata'));
			add('private', delta('private'));
			add('host', delta('host'));
			const connections = delta('connections');
			if (connections / minutes >= SCAN_CONNECTIONS_PER_MINUTE) add('scan', connections);
		}
	}
}
