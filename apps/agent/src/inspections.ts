import type { ContainerInfo } from 'dockerode';

/** How long an inspection is believed while the container's summary stays the same. */
export const BELIEVED_MS = 60_000;

/**
 * Remembers what Docker said about each container. Listing them is one call,
 * but the details take one more each, every couple of seconds. The list says
 * enough to tell when they'd differ: a container's state, its networks, and
 * how long it's been up.
 *
 * Docker rounds that last one ("Up 3 hours"), so a container that restarted
 * says "Up 4 seconds" for its first minute. One counted in seconds is
 * always asked about; others again once a minute, whatever the list says.
 */
export class Inspections<T> {
	#kept = new Map<string, { key: string; at: number; value: T }>();

	constructor(private now: () => number = Date.now) {}

	async of(summary: ContainerInfo, inspect: () => Promise<T>): Promise<T> {
		const key = JSON.stringify([
			summary.Names,
			summary.State,
			summary.Status,
			Object.keys(summary.NetworkSettings?.Networks ?? {}).sort()
		]);
		const kept = this.#kept.get(summary.Id);
		const at = this.now();
		// an engine that doesn't say how long it's been up can't be believed at all
		const settled = !!summary.Status && !/second/i.test(summary.Status);
		if (settled && kept?.key === key && at - kept.at < BELIEVED_MS) return kept.value;
		const value = await inspect();
		this.#kept.set(summary.Id, { key, at, value });
		return value;
	}

	/** Forgets containers that are gone. */
	keepOnly(ids: Iterable<string>) {
		const there = new Set(ids);
		for (const id of this.#kept.keys()) if (!there.has(id)) this.#kept.delete(id);
	}
}
