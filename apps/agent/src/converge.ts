import type { Containment, DesiredState, SecurityCount } from '@tramline/contracts';
import { Holds } from './holds';
import { ingressName } from './caddy';
import { FirewallController, SCAN_CONNECTIONS_PER_MINUTE } from './converge/firewall';
import { IngressController } from './converge/ingress';
import { MeshController, type MeshOptions } from './converge/mesh';
import { RegistryController, registryAuth } from './converge/registry';
import {
	ensureSpotWatch,
	ensureSshWatch,
	ensurePortForwards,
	ensureTcpProxies,
	ensureTunnel,
	TLS_DIR,
	withTls
} from './converge/sidecars';
import { LABELS, type ContainerRuntime, type ManagedContainer, type RunSpec } from './runtime';
import { limitedPorts, toRunSpec } from './spec';
import type { Certificate } from './tls';

export { SCAN_CONNECTIONS_PER_MINUTE, TLS_DIR };

export interface ConvergeOptions {
	/** Usually learned from the control plane at hello; required before the first run. */
	nodeId?: string;
	/**
	 * How long a container stays up after leaving the desired state, so traffic
	 * can move off it first (the ingress reloads its routes within about a second).
	 */
	drainMs?: number;
	now?: () => number;
	log?: (message: string) => void;
	/** This node's WireGuard identity and the image its mesh container runs. */
	mesh?: MeshOptions;
	/** The agent's own image, which TCP proxies run; without it there are none. */
	agentImage?: string;
	/**
	 * The image the firewall container runs (the agent's), which contains
	 * service containers; without it they aren't contained.
	 */
	firewall?: { image: string };
	/** The image the SSH watcher runs, which reads failed logins from the host's auth log. */
	sshWatch?: { image: string };
	/** A service's TLS certificate, created and kept on this node. */
	certificates?: (id: string, names: string[]) => Certificate;
}

export const DEFAULT_DRAIN_MS = 10_000;

/** A container that failed to start is retried after this, doubling up to RETRY_MAX_MS. */
export const RETRY_FIRST_MS = 10_000;
export const RETRY_MAX_MS = 5 * 60_000;

const quiet = () => {};

/** How long a workload gets to shut down after SIGTERM; more for ones with data on a volume. */
export const STOP_TIMEOUT_SECONDS = 10;
export const STATEFUL_STOP_TIMEOUT_SECONDS = 30;

/**
 * Makes the container runtime match a desired state. Idempotent and safe to
 * call repeatedly: it only removes containers Tramline manages, and replaces
 * any whose spec changed.
 */
export class Converger {
	/** Containers whose image is being pulled right now. */
	readonly pulling = new Set<string>();
	/** Containers that could not be started, with the reason (e.g. image not found). */
	readonly errors = new Map<string, string>();
	/** Containers not to start for now, e.g. while their volume is being restored. */
	readonly held = new Holds();

	/** The node whose containers this converger owns. */
	nodeId: string | null;

	#running: Promise<void> | null = null;
	#again = false;
	#latest: DesiredState | null = null;
	/** When each no-longer-desired container was first seen, for draining. */
	#leaving = new Map<string, number>();
	/** When a container that failed to start is tried again, and for which spec. */
	#retries = new Map<string, { at: number; attempts: number; spec: string }>();

	#ingress: IngressController;
	#mesh: MeshController;
	#firewall: FirewallController;
	#registry: RegistryController;

	constructor(
		private runtime: ContainerRuntime,
		private options: ConvergeOptions
	) {
		this.nodeId = options.nodeId ?? null;
		this.#ingress = new IngressController(runtime, () => this.options.log ?? quiet);
		this.#mesh = new MeshController(runtime);
		this.#registry = new RegistryController(runtime);
		this.#firewall = new FirewallController(runtime, () => this.#now());
	}

	get containment(): Containment {
		return this.#firewall.containment;
	}

	get ingressName() {
		return ingressName(this.#node());
	}

	/** Whether a draining container is due for removal, so the agent should converge again. */
	get removalDue() {
		const now = this.#now();
		for (const since of this.#leaving.values()) if (now - since >= this.#drainMs) return true;
		return false;
	}

	/** Containers on the runtime that this node's agent manages. */
	owned(containers: ManagedContainer[]) {
		return containers.filter((c) => c.labels[LABELS.node] === this.nodeId);
	}

	/** Waits until a builder is contained, or says why it can't be. */
	contained(container: string) {
		return this.#firewall.contained(container);
	}
	/** Lets the firewall forget a builder that's gone: its address may go to another container. */
	uncontain() {
		return this.#firewall.refresh();
	}

	/** Waits for a firewall status read, or a registry clean-up, in progress (tests). */
	async settled() {
		await this.#firewall.settled();
		await this.#registry.settled();
	}

	/** What containers tried since the last report; reporting it clears it. */
	takeSecurity(): SecurityCount[] {
		return this.#firewall.takeSecurity();
	}

	/** Volumes this node manages, for the agent's report. */
	async volumes() {
		const nodeId = this.#node();
		return (await this.runtime.listVolumes())
			.filter((v) => v.labels[LABELS.node] === nodeId)
			.map((v) => v.name)
			.sort();
	}

	#node() {
		if (!this.nodeId) throw new Error('nodeId is not known yet');
		return this.nodeId;
	}
	#now() {
		return (this.options.now ?? Date.now)();
	}
	get #drainMs() {
		return this.options.drainMs ?? DEFAULT_DRAIN_MS;
	}

	/** Converges to `desired`; overlapping calls coalesce into one follow-up run. */
	async run(desired: DesiredState): Promise<void> {
		this.#latest = desired;
		// Routes only ever point at live deployments, whose containers already run, so
		// they can go out at once. Waiting for the pass in progress would hold a new
		// route back for as long as another service's image takes to pull.
		void this.#ingress.publishRoutes(this.#node(), desired);
		if (this.#running) {
			this.#again = true;
			return this.#running;
		}
		this.#running = (async () => {
			try {
				do {
					this.#again = false;
					await this.#converge(this.#latest!);
				} while (this.#again);
			} finally {
				this.#running = null;
			}
		})();
		return this.#running;
	}

	async #converge(desired: DesiredState) {
		const log = this.options.log ?? quiet;
		const nodeId = this.#node();
		for (const network of desired.networks) await this.runtime.ensureNetwork(network);
		// before anything starts on a new network, so no container runs uncontained
		await this.#firewall
			.ensure(nodeId, this.options.firewall?.image, desired)
			.catch((error) =>
				log(`containment failed: ${error instanceof Error ? error.message : String(error)}`)
			);

		const wanted = new Map(desired.containers.map((c) => [c.name, toRunSpec(c, nodeId)]));
		const tls = new Map(desired.containers.map((c) => [c.name, c]));
		const existing = this.owned(await this.runtime.list());
		const workloads = existing.filter((c) => c.labels[LABELS.role] === 'workload');
		const present = new Set<string>();
		const stale: ManagedContainer[] = [];

		for (const container of workloads) {
			const spec = wanted.get(container.name);
			if (!spec) stale.push(container);
			else if (spec.labels[LABELS.spec] === container.labels[LABELS.spec])
				present.add(container.name);
			else {
				// same name, different spec: replace in place
				log(`replacing ${container.name}`);
				await this.#stop(container);
			}
		}

		for (const name of this.errors.keys()) {
			// gone, or changed: a new spec deserves a fresh try
			const retry = this.#retries.get(name);
			if (!wanted.has(name) || retry?.spec !== wanted.get(name)!.labels[LABELS.spec]) {
				this.errors.delete(name);
				this.#retries.delete(name);
			}
		}

		// the way to the image registry, before anything pulls from it
		try {
			await this.#registry.ensure(nodeId, this.options.agentImage, desired, existing, log);
		} catch (error) {
			log(`the image registry failed: ${error instanceof Error ? error.message : String(error)}`);
		}

		// a port a service had on this machine from another one may be what a container here needs
		const forwards = new Set((desired.portForwards ?? []).map((f) => f.name));
		for (const container of existing) {
			if (container.labels[LABELS.role] !== 'port-forward' || forwards.has(container.name))
				continue;
			await this.runtime.remove(container.name);
		}

		// 1. start what's missing
		const now = this.#now();
		for (const [name, spec] of wanted) {
			if (present.has(name) || this.held.has(name)) continue;
			// a failed start is tried again later (a registry or Docker hiccup passes)
			if (this.errors.has(name) && now < (this.#retries.get(name)?.at ?? 0)) continue;
			try {
				if (!(await this.runtime.hasImage(spec.image))) {
					this.pulling.add(name);
					log(`pulling ${spec.image}`);
					await this.runtime.pull(spec.image, registryAuth(desired.registry, spec.image));
				}
				for (const volume of spec.volumes ?? []) {
					await this.runtime.ensureVolume(volume.name, {
						[LABELS.managed]: 'true',
						[LABELS.node]: nodeId,
						[LABELS.role]: 'volume'
					});
				}
				// a port meant for some addresses never listens before the firewall limits it
				const unlimited = await this.#firewall.limits(limitedPorts(tls.get(name)!));
				if (unlimited) {
					throw new Error(`Its public ports can't be limited to some addresses: ${unlimited}`);
				}
				await this.#takeOver(spec, stale);
				log(`starting ${name}`);
				await this.runtime.run(withTls(spec, tls.get(name)!, this.options.certificates));
				this.errors.delete(name);
				this.#retries.delete(name);
			} catch (error) {
				this.errors.set(name, error instanceof Error ? error.message : String(error));
				const attempts = (this.#retries.get(name)?.attempts ?? 0) + 1;
				this.#retries.set(name, {
					attempts,
					at: now + Math.min(RETRY_FIRST_MS * 2 ** (attempts - 1), RETRY_MAX_MS),
					spec: spec.labels[LABELS.spec]!
				});
				log(`failed to start ${name}: ${this.errors.get(name)}`);
			} finally {
				this.pulling.delete(name);
			}
		}

		// 2. reach services on other nodes, then point routes at the new deployments
		// (and drop routes to removed ones, even the last)
		try {
			await this.#mesh.ensure(nodeId, this.options.mesh, desired, existing, log);
		} catch (error) {
			// this node's own services and routes don't depend on the mesh
			log(`the mesh failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			await ensureTcpProxies(this.runtime, nodeId, this.options.agentImage, desired, existing);
		} catch (error) {
			log(`a TCP proxy failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			await ensurePortForwards(this.runtime, nodeId, this.options.agentImage, desired, existing);
		} catch (error) {
			log(`forwarding a port failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			await ensureTunnel(this.runtime, nodeId, desired, existing, log);
		} catch (error) {
			log(`the tunnel connector failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (desired.networks.length) await this.#ingress.ensure(nodeId, desired, existing);
		await this.#ingress.publishRoutes(nodeId, desired);
		await ensureSshWatch(this.runtime, nodeId, this.options.sshWatch?.image, existing, log).catch(
			(error) =>
				log(`the SSH watcher failed: ${error instanceof Error ? error.message : String(error)}`)
		);
		await ensureSpotWatch(
			this.runtime,
			nodeId,
			this.options.agentImage,
			desired.spotNotice ?? null,
			existing,
			log
		).catch((error) =>
			log(`the spot watcher failed: ${error instanceof Error ? error.message : String(error)}`)
		);
		// again, now the ingress, the mesh and new containers have addresses
		await this.#firewall
			.ensure(nodeId, this.options.firewall?.image, desired)
			.catch((error) =>
				log(`containment failed: ${error instanceof Error ? error.message : String(error)}`)
			);

		// 3. only then drain and remove what is no longer wanted
		const staleNames = new Set(stale.map((c) => c.name));
		for (const name of this.#leaving.keys()) if (!staleNames.has(name)) this.#leaving.delete(name);
		for (const container of stale) {
			const since = this.#leaving.get(container.name) ?? now;
			this.#leaving.set(container.name, since);
			if (now - since < this.#drainMs) continue;
			log(`removing ${container.name}`);
			await this.#stop(container);
			this.#leaving.delete(container.name);
		}

		// 4. volumes of deleted services, once no container uses them
		if (desired.deletedVolumes.length) {
			const deleted = new Set(desired.deletedVolumes);
			for (const volume of await this.runtime.listVolumes()) {
				if (!deleted.has(volume.name) || volume.labels[LABELS.node] !== nodeId) continue;
				if (await this.runtime.removeVolume(volume.name)) log(`removed volume ${volume.name}`);
			}
		}
	}

	/**
	 * Stops containers on their way out that still have one of this one's
	 * volumes or public ports, without draining them. Two databases on one data
	 * directory corrupt it, and neither can see the other's lock from its own
	 * container; two containers can't publish one port. If one can't be stopped
	 * this throws, so the new one doesn't start.
	 */
	async #takeOver(spec: RunSpec, stale: ManagedContainer[]) {
		const volumes = new Set((spec.volumes ?? []).map((v) => v.name));
		const ports = new Set((spec.ports ?? []).map((p) => p.host));
		for (const old of [...stale]) {
			const volume = old.volumes?.some((v) => volumes.has(v));
			const port = old.ports?.find((p) => ports.has(p));
			if (!volume && port === undefined) continue;
			const has = volume ? `${spec.name}'s volume` : `port ${port}, which ${spec.name} needs`;
			(this.options.log ?? quiet)(`stopping ${old.name}: it has ${has}`);
			await this.#stop(old);
			this.#leaving.delete(old.name);
			stale.splice(stale.indexOf(old), 1);
		}
	}

	/** Stops a workload gracefully (databases flush to disk), then removes it. */
	async #stop(container: ManagedContainer) {
		const stateful = container.labels[LABELS.stateful] === 'true';
		await this.runtime.stop(
			container.name,
			stateful ? STATEFUL_STOP_TIMEOUT_SECONDS : STOP_TIMEOUT_SECONDS
		);
		await this.runtime.remove(container.name);
	}
}
