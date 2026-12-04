import type { DesiredState } from '@tramline/contracts';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DISK_PRESSURE } from './builder/helpers';
import { LABELS, type ContainerRuntime, type ManagedContainer } from './runtime';

/** An image no container has used for this long is removed. */
export const UNUSED_GRACE_MS = 24 * 3600_000;
/** How often to look for unused images; under disk pressure, every pass. */
export const SWEEP_EVERY_MS = 3600_000;

/** Built images are kept (the newest few) by the builder, for rollbacks. */
const BUILT = /^tramline\//;

type Ledger = Record<string, { lastUsed: number }>;

/**
 * Removes images Tramline's workloads ran, once no container has used them
 * for a day (at once when the disk is under pressure): an older version of a
 * service, or a deleted one's. Only images it saw a workload run are ever
 * candidates, never anything else on a shared Docker host, and Docker itself
 * refuses to remove one any container still uses.
 */
export class ImageJanitor {
	#ledger: Ledger;
	#file: string;
	#lastSweep = 0;

	constructor(
		private runtime: Pick<ContainerRuntime, 'imageId' | 'imageTags' | 'removeImage'>,
		private options: {
			stateDir: string;
			log?: (message: string) => void;
			now?: () => number;
		}
	) {
		this.#file = path.join(options.stateDir, 'images.json');
		this.#ledger = this.#load();
	}

	#now() {
		return this.options.now?.() ?? Date.now();
	}

	/** Notes the images workloads run now. */
	observe(containers: ManagedContainer[]) {
		const now = this.#now();
		let changed = false;
		for (const c of containers) {
			if (c.labels[LABELS.role] !== 'workload' || !c.imageId) continue;
			changed ||= !this.#ledger[c.imageId];
			this.#ledger[c.imageId] = { lastUsed: now };
		}
		if (changed) this.#save();
	}

	/**
	 * Removes the images no container uses that have been unused long enough.
	 * Runs at most hourly, or on every call while the disk is under pressure.
	 */
	async sweep(
		desired: DesiredState,
		containers: ManagedContainer[],
		disk: { usedMb: number; totalMb: number } | null
	) {
		const now = this.#now();
		const pressure = !!disk && disk.totalMb > 0 && disk.usedMb / disk.totalMb >= DISK_PRESSURE;
		if (!pressure && now - this.#lastSweep < SWEEP_EVERY_MS) return;
		this.#lastSweep = now;

		const inUse = new Set(containers.map((c) => c.imageId).filter(Boolean));
		// what the control plane wants run here, even if its container isn't up yet
		const wanted = new Set(
			await Promise.all(desired.containers.map((c) => this.runtime.imageId(c.image)))
		);
		const removed: string[] = [];
		for (const [id, entry] of Object.entries(this.#ledger)) {
			if (inUse.has(id) || wanted.has(id)) {
				entry.lastUsed = now;
				continue;
			}
			if (!pressure && now - entry.lastUsed < UNUSED_GRACE_MS) continue;
			const tags = await this.runtime.imageTags(id);
			if (tags.some((t) => BUILT.test(t))) {
				// the builder keeps these
				delete this.#ledger[id];
				continue;
			}
			await this.runtime
				.removeImage(id)
				.catch((error) =>
					this.options.log?.(
						`removing unused image ${id.slice(7, 19)} failed: ${error instanceof Error ? error.message : String(error)}`
					)
				);
			// gone: forget it. Still there, a container Tramline doesn't manage uses it: try again later
			if (!(await this.runtime.imageId(id))) {
				removed.push(tags[0] ?? id.slice(7, 19));
				delete this.#ledger[id];
			}
		}
		if (removed.length) {
			this.options.log?.(`removed ${removed.length} unused image(s): ${removed.join(', ')}`);
		}
		this.#save();
	}

	#load(): Ledger {
		try {
			return JSON.parse(readFileSync(this.#file, 'utf8')) as Ledger;
		} catch {
			return {};
		}
	}

	#save() {
		try {
			writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.#ledger));
			renameSync(`${this.#file}.tmp`, this.#file);
		} catch {
			// a read-only or full disk: the ledger is rebuilt from what runs
		}
	}
}
