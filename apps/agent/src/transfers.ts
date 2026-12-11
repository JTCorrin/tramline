import type { DesiredState, DesiredTransfer, TransferReport } from '@tramline/contracts';
import { STATEFUL_STOP_TIMEOUT_SECONDS } from './converge';
import { meshAlias, meshNetworkName } from './mesh';
import { LABELS, type ContainerRuntime } from './runtime';

export const transferHelperName = (id: string) => `tl-transfer-${id}`;
/** The receiving helper's name on its node's mesh network, where the mesh container delivers to it. */
export const transferAlias = (id: string) => `${id}.transfer.mesh.tramline.internal`;

/** Where the helper finds the agent program, in the agent's own image. */
const PROGRAM = ['node', '/opt/tramline/agent.mjs', 'transfer'];

export interface TransfersOptions {
	nodeId: () => string;
	/** The agent's image, which the helpers run; null without a mesh. */
	agentImage: string | null;
	/** Keeps containers stopped: convergence must not start them while their volume is copied. */
	hold: (names: string[]) => void;
	release: (names: string[]) => void;
	log: (message: string) => void;
}

interface Running {
	report: TransferReport;
	held: string[];
	controller: AbortController;
	done: boolean;
}

/**
 * Copies volumes to and from other nodes, as the control plane asks. Each
 * transfer runs in a helper container on the node's mesh network, from the
 * agent's own image (see transfer.ts).
 *
 * A sender first makes sure the receiver is there, then stops the service's
 * containers and keeps them stopped, even after the copy: the control plane
 * either moves the service (and stops asking) or gives up (and stops asking),
 * and only then are they let go. That way the source's data never changes
 * after it was copied, unless the move is abandoned.
 */
export class Transfers {
	readonly #jobs = new Map<string, Running>();

	constructor(
		private runtime: ContainerRuntime,
		private options: TransfersOptions
	) {}

	get reports(): TransferReport[] {
		return [...this.#jobs.values()].map((j) => ({ ...j.report }));
	}

	/** Removes helpers a previous run left behind (the agent restarted mid-copy). */
	async reap() {
		for (const c of await this.runtime.list()) {
			const id = c.name.slice(transferHelperName('').length);
			if (c.labels[LABELS.role] === 'transfer' && !this.#jobs.has(id)) {
				await this.#remove(c.name);
			}
		}
	}

	/** Starts what's new, and lets go of what the control plane no longer asks for. */
	sync(desired: DesiredState) {
		const wanted = new Map((desired.transfers ?? []).map((t) => [t.id, t]));
		for (const [id, job] of this.#jobs) {
			if (wanted.has(id)) continue;
			if (job.done) {
				this.#finish(id, job);
				continue;
			}
			if (job.controller.signal.aborted) continue;
			job.controller.abort();
			// removing the helper ends what runs inside it; the job then finishes
			void this.#remove(transferHelperName(id));
		}
		for (const transfer of wanted.values()) {
			if (this.#jobs.has(transfer.id)) continue;
			const job: Running = {
				report: {
					id: transfer.id,
					role: transfer.role,
					state: 'running',
					bytes: 0,
					total: null,
					sha256: null,
					error: null
				},
				held: [],
				controller: new AbortController(),
				done: false
			};
			this.#jobs.set(transfer.id, job);
			this.options.log(`${transfer.role === 'send' ? 'sending' : 'receiving'} ${transfer.volume}`);
			void this.#run(transfer, job)
				.then(({ bytes, sha256 }) => {
					job.report = { ...job.report, state: 'succeeded', bytes, sha256 };
					this.options.log(`${transfer.role === 'send' ? 'sent' : 'received'} ${transfer.volume}`);
				})
				.catch((error: unknown) => {
					const message = error instanceof Error ? error.message : String(error);
					job.report = { ...job.report, state: 'failed', error: message.slice(0, 1000) };
					this.options.log(`copying ${transfer.volume} failed: ${message}`);
				})
				.finally(async () => {
					job.done = true;
					await this.#remove(transferHelperName(transfer.id));
					// dropped while running: nothing else will let its containers go
					if (job.controller.signal.aborted) this.#finish(transfer.id, job);
				});
		}
	}

	/** Stops (given a timeout) and removes a container; one that's already gone is fine. */
	async #remove(name: string, stopSeconds?: number) {
		try {
			if (stopSeconds !== undefined) await this.runtime.stop(name, stopSeconds);
		} catch {
			// already stopped or gone
		}
		try {
			await this.runtime.remove(name);
		} catch {
			// already gone
		}
	}

	#finish(id: string, job: Running) {
		this.#jobs.delete(id);
		if (job.held.length) this.options.release(job.held);
	}

	async #run(transfer: DesiredTransfer, job: Running) {
		const image = this.options.agentImage;
		if (!image) throw new Error('This node is not in the mesh');
		const nodeId = this.options.nodeId();
		const name = transferHelperName(transfer.id);
		const signal = job.controller.signal;
		const check = () => {
			if (signal.aborted) throw new Error('The move was called off');
		};
		await this.#remove(name);
		if (!(await this.runtime.hasImage(image))) await this.runtime.pull(image);
		const receiving = transfer.role === 'receive';
		if (receiving) {
			await this.runtime.ensureVolume(transfer.volume, {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'volume'
			});
		}
		check();
		await this.runtime.run({
			name,
			image,
			cmd: ['transfer-idle'],
			env: {},
			network: meshNetworkName(nodeId),
			aliases: receiving ? [transferAlias(transfer.id)] : [],
			restart: { name: 'no', maxRetries: 0 },
			volumes: [{ name: transfer.volume, target: '/data', readOnly: !receiving }],
			security: {
				// reading files other users own, or writing them back with their owners
				capabilities: receiving
					? ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'MKNOD']
					: ['DAC_READ_SEARCH'],
				pidsLimit: 64,
				memoryMb: 256,
				readOnlyRootFilesystem: true
			},
			labels: {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'transfer'
			}
		});

		const env = {
			TRAMLINE_TRANSFER: JSON.stringify({
				host: meshAlias(nodeId),
				port: transfer.port,
				token: transfer.token
			})
		};
		const step = async (role: 'probe' | 'send' | 'receive') => {
			check();
			let result: { bytes?: number; sha256?: string; error?: string } = {};
			const code = await this.runtime.execStream(name, [...PROGRAM, role], {
				env,
				onLine: (stream, line) => {
					if (stream !== 'stdout') return;
					let event: Record<string, unknown>;
					try {
						event = JSON.parse(line) as Record<string, unknown>;
					} catch {
						return;
					}
					if (typeof event.bytes === 'number') job.report.bytes = event.bytes;
					if (typeof event.total === 'number') job.report.total = event.total;
					if (event.done || event.error) result = event as typeof result;
				}
			});
			if (code !== 0 || result.error) throw new Error(result.error ?? `exited with ${code}`);
			return result;
		};

		if (receiving) {
			const result = await step('receive');
			return { bytes: result.bytes!, sha256: result.sha256! };
		}
		await step('probe');
		check();
		// from here the service is down until it runs on the other node, or the move is called off
		job.held = transfer.stop;
		this.options.hold(job.held);
		for (const container of transfer.stop) {
			// gracefully, as convergence would: a database flushes to disk first
			await this.#remove(container, STATEFUL_STOP_TIMEOUT_SECONDS);
		}
		const result = await step('send');
		return { bytes: result.bytes!, sha256: result.sha256! };
	}
}
