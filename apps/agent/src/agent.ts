import {
	AGENT_FEATURES,
	AGENT_PROTOCOL_VERSION,
	type AgentHello,
	type BuildReport,
	type DesiredState,
	type JobReport
} from '@tramline/contracts';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Backups, DATA_DEADLINE_MS } from './backups';
import { BucketKeeper } from './buckets';
import { Certificates } from './certificates';
import { Transfers } from './transfers';
import { BucketRelay } from './bucket-relay';
import { runQuery } from './query';
import { Builder, type BuilderOptions } from './builder';
import { registryAuth } from './converge/registry';
import { ControlPlaneError, type ControlPlane } from './client';
import { Converger } from './converge';
import { detectGpus } from './gpus';
import { JobCancelled, JobQueue } from './jobs';
import { meshKeys } from './mesh';
import { serviceCertificate } from './tls';
import { AccessShipper } from './access';
import { SpotNotices } from './spotwatch';
import { HealthChecker } from './health';
import { LogShipper } from './logs';
import { ImageJanitor } from './images';
import { MetricsSampler, readDisk } from './metrics';
import type { ContainerRuntime, ManagedContainer } from './runtime';
import type { SelfUpdater } from './self-update';
import type { ControlPlaneUpdater } from './control-plane-update';
import { observe } from './state';

export interface AgentOptions {
	runtime: ContainerRuntime;
	client: Pick<ControlPlane, 'hello' | 'desired' | 'report' | 'logs'> &
		Partial<Pick<ControlPlane, 'answer' | 'answerBucket' | 'metrics' | 'access'>>;
	stateDir: string;
	version: string;
	reportIntervalMs?: number;
	/** How often to sample and send resource metrics (default 15 seconds; 0 turns them off). */
	metricsIntervalMs?: number;
	/** Where to read the machine's CPU and memory; tests point it elsewhere. */
	procDir?: string;
	/** Re-converge this often even without changes, to repair drift (e.g. a container removed by hand). */
	healIntervalMs?: number;
	/** Called when the control plane rejects the token, e.g. to re-read a rotated token file. */
	onUnauthorized?: () => void;
	/** Wait this long before retrying after a rejected token. */
	unauthorizedBackoffMs?: number;
	/** For downloads (build tools) and backup uploads; tests pass a fake. */
	fetcher?: typeof fetch;
	/** Fetches a verified build tool binary; tests pass a fake. */
	tools?: BuilderOptions['tools'];
	/** Memory each build may use. */
	buildMemoryMb?: number;
	/** Where to look for NVIDIA GPUs; tests point it elsewhere. */
	gpuDir?: string;
	log?: (message: string) => void;
	/**
	 * Join the WireGuard mesh: the agent's own image (which the mesh container
	 * and TCP proxies run) and where
	 * other nodes reach this one (`host:port`, UDP; null behind NAT). The key
	 * pair is created in the state directory.
	 */
	mesh?: { image: string; endpoint: string | null };
	/** The image the firewall container runs, which contains service containers; absent turns it off. */
	firewall?: { image: string };
	/** The image the object browser's relay to self-hosted buckets runs (see bucket-relay.ts); absent turns it off. */
	bucketRelay?: { image: string };
	/** The image the SSH watcher runs (see sshwatch.ts); absent turns it off. */
	sshWatch?: { image: string };
	/** Updates the agent when the control plane asks; absent where it can't (outside a container). */
	selfUpdate?: SelfUpdater;
	/** The agent Docker Compose runs next to the control plane: it can update the control plane. */
	controlPlaneUpdate?: ControlPlaneUpdater;
}

/** How long a build may run (the control plane gives up after 30 minutes too). */
export const BUILD_DEADLINE_MS = 30 * 60_000;
export const SCAN_DEADLINE_MS = 20 * 60_000;
/** Backups, restores and drills. */
/** How long a backup, restore or drill that was told to stop may take over it before the next starts. */
const STOP_GRACE_MS = 30_000;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The node agent: three loops sharing one desired state.
 *
 * - sync: long-polls the control plane for desired state and converges to it
 * - report: observes containers, runs healthchecks, reports actual state
 * - logs: ships container logs in batches
 * - access: ships what the ingress and TCP proxies logged about incoming traffic
 * - metrics: samples the node and its workloads, and sends the samples
 */
export class Agent {
	desired: DesiredState | null = null;
	dockerError: string | null = null;
	readonly converger: Converger;
	readonly health: HealthChecker;
	readonly logs: LogShipper;
	/** null when the control plane client can't take access logs. */
	readonly access: AccessShipper | null;
	readonly spot: SpotNotices;
	readonly builder: Builder;
	readonly images: ImageJanitor;
	readonly metrics: MetricsSampler;
	/** Builds this agent has started, by deployment, until the control plane stops asking for them. */
	readonly builds = new Map<string, BuildReport>();
	readonly backups: Backups;
	readonly buckets: BucketKeeper;
	/** Certificates services were given for their own domains. */
	readonly certificates: Certificates;
	/** Volumes being copied to or from other nodes. */
	readonly transfers: Transfers;
	/** null when the agent can't run the relay. */
	readonly relay: BucketRelay | null;
	/** Backups and restores this agent has started, until the control plane stops asking for them. */
	readonly jobs = {
		backup: new Map<string, JobReport>(),
		restore: new Map<string, JobReport>(),
		drill: new Map<string, JobReport>()
	};
	/**
	 * Builds run one at a time, and so do image scans, but a scan never waits
	 * for a long build. Backups and restores share a queue of their own. Every
	 * job has a deadline, and a build or scan the control plane stops asking
	 * for is cancelled: its builder is removed and the queue moves on.
	 */
	readonly queues = {
		build: new JobQueue(),
		scan: new JobQueue(),
		data: new JobQueue()
	};

	/** Data browser queries already answered (or being answered), until the control plane drops them. */
	#queries = new Set<string>();
	#abort = new AbortController();
	#lastHeal = 0;
	#log: (message: string) => void;
	#meshPublicKey: string | null;

	constructor(private options: AgentOptions) {
		this.#log = options.log ?? ((message) => console.log(`[agent] ${message}`));
		const keys = options.mesh ? meshKeys(options.stateDir) : null;
		this.#meshPublicKey = keys?.publicKey ?? null;
		this.converger = new Converger(options.runtime, {
			log: this.#log,
			agentImage: options.mesh?.image,
			firewall: options.firewall,
			sshWatch: options.sshWatch,
			certificates: (id, names) => serviceCertificate(options.stateDir, id, names),
			mesh: options.mesh && keys ? { ...options.mesh, privateKey: keys.privateKey } : undefined
		});
		this.health = new HealthChecker(options.runtime, () => this.converger.ingressName);
		this.logs = new LogShipper(options.runtime, (lines) => options.client.logs(lines));
		const sendAccess = options.client.access?.bind(options.client);
		this.access = sendAccess ? new AccessShipper(options.runtime, sendAccess) : null;
		this.spot = new SpotNotices(options.runtime);
		this.buckets = new BucketKeeper(options.runtime, { log: this.#log });
		this.certificates = new Certificates(options.runtime, {
			stateDir: options.stateDir,
			ingress: () => this.converger.ingressName,
			log: this.#log
		});
		this.transfers = new Transfers(options.runtime, {
			nodeId: () => {
				if (!this.converger.nodeId) throw new Error('nodeId is not known yet');
				return this.converger.nodeId;
			},
			agentImage: options.mesh?.image ?? null,
			hold: (owner, names) => this.converger.held.hold(owner, names),
			release: (owner) => this.#release(owner),
			log: this.#log
		});
		this.relay = options.bucketRelay
			? new BucketRelay(options.runtime, {
					image: options.bucketRelay.image,
					nodeId: () => {
						if (!this.converger.nodeId) throw new Error('nodeId is not known yet');
						return this.converger.nodeId;
					}
				})
			: null;
		this.metrics = new MetricsSampler(options.runtime, {
			procDir: options.procDir,
			diskDir: options.stateDir
		});
		this.builder = new Builder(options.runtime, {
			stateDir: options.stateDir,
			nodeId: () => {
				if (!this.converger.nodeId) throw new Error('nodeId is not known yet');
				return this.converger.nodeId;
			},
			onLine: (deploymentId, line) =>
				this.logs.push({ deploymentId, ts: new Date().toISOString(), stream: 'build', line }),
			fetcher: options.fetcher,
			tools: options.tools,
			memoryMb: options.buildMemoryMb,
			// MemAvailable: what the node could give a build without swapping or killing anything
			freeMemoryMb: () => Math.round(os.freemem() / 1024 / 1024),
			disk: () => readDisk(options.stateDir),
			log: this.#log,
			contained: (container) => this.converger.contained(container),
			released: () => void this.converger.uncontain().catch(() => {})
		});
		this.images = new ImageJanitor(options.runtime, { stateDir: options.stateDir, log: this.#log });
		this.backups = new Backups(options.runtime, {
			stateDir: options.stateDir,
			nodeId: () => {
				if (!this.converger.nodeId) throw new Error('nodeId is not known yet');
				return this.converger.nodeId;
			},
			hold: (owner, names) => this.converger.held.hold(owner, names),
			fetcher: options.fetcher,
			release: (owner) => this.#release(owner),
			relay: this.relay
				? (via, request) => {
						if (!this.desired) throw new Error('No desired state yet');
						return this.relay!.transfer(this.desired, via, request);
					}
				: undefined,
			log: this.#log
		});
	}

	get stopped() {
		return this.#abort.signal.aborted;
	}

	async start() {
		await this.hello();
		// builders a previous run left behind, e.g. a build cut short by a restart
		await this.builder
			.reap()
			.catch((error) => this.#log(`reaping builders: ${errorMessage(error)}`));
		await this.backups
			.reap()
			.catch((error) => this.#log(`reaping backup helpers: ${errorMessage(error)}`));
		await this.transfers
			.reap()
			.catch((error) => this.#log(`reaping transfers: ${errorMessage(error)}`));
		// long-polls normally wait server-side; the floor stops a misbehaving server from causing a busy loop
		void this.#loop('sync', () => this.sync(), 100);
		void this.#loop('report', () => this.tick(), this.options.reportIntervalMs ?? 2_000);
		void this.#loop('logs', () => this.logs.flush(), 500);
		if (this.access) void this.#loop('access', () => this.access!.flush(), 1_000);
		const metricsEvery = this.options.metricsIntervalMs ?? 15_000;
		if (metricsEvery && this.options.client.metrics) {
			void this.#loop('metrics', () => this.sendMetrics(), metricsEvery);
		}
	}

	/** One metrics cycle; the first only sets the baselines the next ones measure from. */
	async sendMetrics() {
		const batch = await this.metrics.sample(this.desired);
		if (batch.node || batch.containers.length) await this.options.client.metrics?.(batch);
	}

	stop() {
		this.#abort.abort();
		this.logs.stop();
		this.access?.stop();
		this.spot.stop();
	}

	/** Starts what `owner` kept stopped, unless something else still needs it stopped. */
	#release(owner: string) {
		if (this.converger.held.release(owner) && this.desired) void this.converger.run(this.desired);
	}

	async #loop(name: string, step: () => Promise<unknown>, every: number) {
		while (!this.stopped) {
			try {
				await step();
				if (every) await sleep(every, undefined, { signal: this.#abort.signal });
			} catch (error) {
				if (this.stopped) return;
				await this.#backoff(name, error);
			}
		}
	}

	/**
	 * Waits before retrying. A rejected token is never fatal: it may have been
	 * rotated (so re-read it), or the control plane may be briefly misbehaving.
	 */
	async #backoff(step: string, error: unknown) {
		let wait = 2_000;
		if (error instanceof ControlPlaneError && error.status === 401) {
			this.#log(
				`${step}: the control plane rejected this agent's token; retrying with a fresh read`
			);
			this.options.onUnauthorized?.();
			wait = this.options.unauthorizedBackoffMs ?? 30_000;
		} else {
			this.#log(`${step}: ${errorMessage(error)}`);
		}
		await sleep(wait, undefined, { signal: this.#abort.signal }).catch(() => {});
	}

	/** Registers with the control plane, retrying until it is reachable. */
	async hello() {
		for (;;) {
			try {
				const { nodeId } = await this.options.client.hello(await this.describe());
				this.converger.nodeId = nodeId;
				return;
			} catch (error) {
				await this.#backoff('hello', error);
				if (this.stopped) throw error;
			}
		}
	}

	/** What the agent tells the control plane about this machine. */
	async describe(): Promise<AgentHello> {
		let docker: AgentHello['docker'] = null;
		try {
			docker = { version: await this.options.runtime.version() };
			this.dockerError = null;
		} catch (error) {
			this.dockerError = `Docker is unavailable: ${errorMessage(error)}`;
		}
		return {
			protocol: AGENT_PROTOCOL_VERSION,
			agentVersion: this.options.version,
			// only an agent that knows its own container can replace it
			features: AGENT_FEATURES.filter(
				(f) =>
					(f !== 'self-update' || !!this.options.selfUpdate?.image) &&
					// the spot watcher runs the agent's own image
					(f !== 'spot-notice' || !!this.options.mesh?.image) &&
					// so does the registry's gate, and the registry is reached over the mesh
					(f !== 'registry' || !!this.options.mesh?.image) &&
					(f !== 'control-plane-update' || !!this.options.controlPlaneUpdate) &&
					(f !== 'bucket-relay' || !!this.options.bucketRelay)
			),
			hostname: os.hostname(),
			os: os.platform(),
			arch: os.arch(),
			cpus: os.cpus().length,
			memoryMb: Math.round(os.totalmem() / 1024 / 1024),
			docker,
			dockerError: this.dockerError,
			image: this.options.selfUpdate?.image
				? {
						reference: this.options.selfUpdate.image.reference,
						id: this.options.selfUpdate.image.id
					}
				: null,
			gpus: await detectGpus(this.options.gpuDir),
			gpuRuntime: await this.options.runtime.gpuRuntime().catch(() => false),
			mesh: this.#meshPublicKey
				? { publicKey: this.#meshPublicKey, endpoint: this.options.mesh?.endpoint ?? null }
				: null
		};
	}

	/** One long-poll; converges if the desired state changed. */
	async sync() {
		const next = await this.options.client.desired(
			this.desired?.revision ?? null,
			this.#abort.signal
		);
		if (!next) return;
		this.desired = next;
		this.options.selfUpdate?.want(next.agentUpdate);
		this.options.controlPlaneUpdate?.want(next.controlPlaneUpdate);
		if (!this.dockerError) {
			this.#startBuilds(next);
			this.#answerQueries(next);
			this.#relayBucketRequests(next);
			await this.converger.run(next);
			this.#lastHeal = Date.now();
		}
	}

	/** Queues the builds and image scans the control plane wants, and cancels ones it has moved past. */
	#startBuilds(desired: DesiredState) {
		const jobs = [
			...desired.builds.map((job) => ({
				id: job.deploymentId,
				queue: 'build' as const,
				deadlineMs: BUILD_DEADLINE_MS,
				run: (signal: AbortSignal) =>
					this.builder.build(
						job,
						signal,
						job.push ? registryAuth(desired.registry, `${job.push.repository}:`) : undefined
					)
			})),
			...desired.scans.map((job) => ({
				id: job.deploymentId,
				queue: 'scan' as const,
				deadlineMs: SCAN_DEADLINE_MS,
				run: (signal: AbortSignal) => this.builder.scanImage(job, signal)
			}))
		];
		const wanted = new Set(jobs.map((job) => job.id));
		for (const [id, build] of this.builds) {
			if (wanted.has(id)) continue;
			// timed out or removed on the control plane: stop the work itself
			if (build.state === 'running') {
				this.queues.build.cancel(id, 'No longer wanted');
				this.queues.scan.cancel(id, 'No longer wanted');
				// one that never started is simply gone; a running one reports when it has stopped
				if (this.queues.build.state(id) !== 'running' && this.queues.scan.state(id) !== 'running') {
					this.builds.delete(id);
				}
			} else this.builds.delete(id);
		}
		for (const job of jobs) {
			if (this.builds.has(job.id)) continue;
			this.builds.set(job.id, {
				deploymentId: job.id,
				state: 'running',
				image: null,
				commit: null,
				error: null
			});
			const queue = this.queues[job.queue];
			queue.forget(job.id);
			queue.add(
				job.id,
				(signal) => {
					this.#log(`${job.queue} ${job.id}`);
					return job.run(signal);
				},
				{
					deadlineMs: job.deadlineMs,
					done: (result) => {
						const report: BuildReport =
							result instanceof Error
								? {
										deploymentId: job.id,
										state: 'failed',
										image: null,
										commit: null,
										error: result.message
									}
								: result;
						this.#log(
							`${job.queue} ${job.id} ${report.state}${report.error ? `: ${report.error}` : ''}`
						);
						if (result instanceof JobCancelled && !this.#wantsBuild(job.id)) {
							this.builds.delete(job.id);
						} else this.builds.set(job.id, report);
					}
				}
			);
		}
	}

	#wantsBuild(id: string) {
		return (
			!!this.desired?.builds.some((b) => b.deploymentId === id) ||
			!!this.desired?.scans.some((b) => b.deploymentId === id)
		);
	}

	/**
	 * Queues backups or restores the control plane wants, one at a time, and
	 * forgets finished ones it has moved past. Jobs whose presigned URL hasn't
	 * arrived yet wait for the next state. Each has a deadline, after which the
	 * queue moves on and the job is reported failed.
	 */
	#startJobs<T extends { id: string; url: string | null }>(
		kind: 'backup' | 'restore' | 'drill',
		wanted: T[],
		run: (job: T, signal: AbortSignal) => Promise<JobReport>
	) {
		const reports = this.jobs[kind];
		const ids = new Set(wanted.map((job) => job.id));
		for (const [id, report] of reports) {
			if (ids.has(id)) continue;
			if (report.state !== 'running') reports.delete(id);
			// the control plane gave up on it; one still waiting sees that when its turn comes
			else if (this.queues.data.state(id) === 'running') {
				this.queues.data.cancel(id, 'No longer wanted');
			}
		}
		for (const job of wanted) {
			if (reports.has(job.id)) continue;
			reports.set(job.id, { id: job.id, state: 'running', size: null, error: null, detail: null });
			this.queues.data.forget(job.id);
			this.queues.data.add(
				job.id,
				async (signal) => {
					const current = this.desired?.[
						kind === 'backup' ? 'backups' : kind === 'restore' ? 'restores' : 'drills'
					] as T[] | undefined;
					const latest = current?.find((j) => j.id === job.id);
					// it may have been dropped while waiting its turn
					if (!latest) return null;
					this.#log(`${kind} ${job.id}`);
					// told to stop, it ends by itself and cleans up; the next only goes ahead without
					// that when it doesn't
					return Promise.race([
						run(latest, signal),
						new Promise<never>((_, reject) =>
							signal.addEventListener(
								'abort',
								() => setTimeout(() => reject(signal.reason), STOP_GRACE_MS).unref(),
								{ once: true }
							)
						)
					]);
				},
				{
					deadlineMs: DATA_DEADLINE_MS,
					done: (result) => {
						if (result === null) {
							reports.delete(job.id);
							return;
						}
						const report: JobReport =
							result instanceof Error
								? { id: job.id, state: 'failed', size: null, error: result.message, detail: null }
								: result;
						this.#log(
							`${kind} ${job.id} ${report.state}${report.error ? `: ${report.error}` : ''}`
						);
						reports.set(job.id, report);
					}
				}
			);
		}
	}

	/** Sends new object browser requests to self-hosted buckets straight away. */
	#relayBucketRequests(desired: DesiredState) {
		const answer = this.options.client.answerBucket;
		if (!this.relay || !answer) return;
		void this.relay
			.sync(desired, (id, result) => answer.call(this.options.client, id, result))
			.catch((error) => this.#log(`bucket request: ${errorMessage(error)}`));
	}

	/** Runs new data browser queries straight away; they are small and read-only. */
	#answerQueries(desired: DesiredState) {
		const wanted = new Set(desired.queries.map((q) => q.id));
		for (const id of this.#queries) if (!wanted.has(id)) this.#queries.delete(id);
		for (const query of desired.queries) {
			if (this.#queries.has(query.id)) continue;
			this.#queries.add(query.id);
			void runQuery(this.options.runtime, query)
				.then((result) => this.options.client.answer?.(query.id, result))
				.catch((error) => this.#log(`query ${query.id}: ${errorMessage(error)}`));
		}
	}

	/** One report cycle. */
	async tick() {
		let containers: ManagedContainer[] = [];
		try {
			containers = this.converger.owned(await this.options.runtime.list());
			if (this.dockerError) {
				this.#log('Docker is back');
				await this.hello();
			}
		} catch (error) {
			if (!this.dockerError) {
				this.dockerError = `Docker is unavailable: ${errorMessage(error)}`;
				this.#log(this.dockerError);
			}
		}

		let desired = this.desired;
		let volumes: string[] | undefined;
		if (desired && !this.dockerError) {
			let converged = false;
			const heal = Date.now() - this.#lastHeal >= (this.options.healIntervalMs ?? 15_000);
			if (heal || this.converger.removalDue) {
				this.#lastHeal = Date.now();
				await this.converger.run(desired);
				containers = this.converger.owned(await this.options.runtime.list());
				converged = true;
			}
			// a full converge can take minutes (pulling images): sync may have brought a newer
			// desired state meanwhile, and its builds, scans and jobs mustn't be taken for ones
			// the control plane no longer wants. Everything from here works from the latest
			desired = this.desired ?? desired;
			await this.health.check(desired, containers);
			this.logs.sync(containers);
			await this.access?.sync(containers, desired.ingress.trustedProxies);
			this.spot.sync(containers);
			await this.relay
				?.sweep(containers)
				.catch((error) => this.#log(`removing the bucket relay failed: ${errorMessage(error)}`));
			await this.buckets
				.sync(desired, containers)
				.catch((error) => this.#log(`loading bucket keys failed: ${errorMessage(error)}`));
			await this.certificates
				.sync(desired, containers)
				.catch((error) => this.#log(`handing out certificates failed: ${errorMessage(error)}`));
			// and again: the checks above wait too
			const latest = this.desired ?? desired;
			this.images.observe(containers);
			await this.images
				.sweep(latest, containers, readDisk(this.options.stateDir))
				.catch((error) => this.#log(`cleaning up images failed: ${errorMessage(error)}`));
			this.#startBuilds(latest);
			this.#startJobs('backup', latest.backups, (job, signal) => this.backups.backup(job, signal));
			this.#startJobs('restore', latest.restores, (job, signal) =>
				this.backups.restore(job, signal)
			);
			this.#startJobs('drill', latest.drills, (job, signal) => this.backups.drill(job, signal));
			this.transfers.sync(latest);
			// only news when one is gone, which the control plane waits for once it asked
			if (converged || latest.deletedVolumes.length) {
				volumes = await this.converger.volumes().catch(() => undefined);
			}
		}

		await this.options.client.report({
			containers:
				desired && !this.dockerError
					? observe(desired, containers, this.converger, this.health)
					: [],
			builds: [...this.builds.values()],
			backups: [...this.jobs.backup.values()],
			restores: [...this.jobs.restore.values()],
			drills: [...this.jobs.drill.values()],
			...(this.transfers.reports.length ? { transfers: this.transfers.reports } : {}),
			buckets: this.buckets.report,
			...(desired?.certificates?.length ? { certificates: this.certificates.report(desired) } : {}),
			agentUpdate: this.options.selfUpdate?.report ?? null,
			controlPlaneUpdate: this.options.controlPlaneUpdate?.report ?? null,
			volumes,
			revision: desired?.revision ?? null,
			dockerError: this.dockerError,
			containment: this.converger.containment,
			security: this.converger.takeSecurity(),
			sshWatch: this.access?.sshWatch ?? 'off',
			...(this.spot.notice ? { spotNotice: this.spot.notice } : {})
		});
	}
}
