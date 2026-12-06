import type { SpotNotice, SpotNoticeProtocol } from '@tramline/contracts';
import { SPOT_NOTICE_PROTOCOLS } from '@tramline/contracts';
import { LABELS, type ContainerRuntime, type ManagedContainer } from './runtime';

/**
 * A spot machine's notice that its provider is taking it back
 * (`agent.mjs spotwatch <protocol>`). A container of the agent's own image,
 * on the host's network (the metadata service answers only the machine: on
 * AWS, not one hop further, so not a container on Docker's bridge), with no
 * capabilities, nothing mounted and a read-only root, asks the metadata
 * service every few seconds and prints a JSON line when the notice comes.
 * The agent reads its log and reports the notice, and the control plane
 * moves the machine's work off it while it still runs.
 *
 * Service containers can't reach the metadata service (containment blocks
 * it); this one can, and reads only the one path it needs.
 */

export const spotWatchName = (nodeId: string) => `tramline-spotwatch-${nodeId}`;

/** How often the metadata service is asked; AWS suggests every five seconds. */
export const SPOT_POLL_MS = 5_000;
/** Failed asks in a row before the watcher says it can't watch. */
const FAILURES_BEFORE_UNAVAILABLE = 6;
const METADATA = 'http://169.254.169.254';
const TIMEOUT_MS = 2_000;

type Fetch = typeof fetch;
export type Notice = { action: string; at: string | null };

const iso = (value: unknown) => {
	if (typeof value !== 'string') return null;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

async function get(f: Fetch, url: string, headers: Record<string, string>, method = 'GET') {
	return f(url, { method, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/** Asks one protocol's metadata service once: the notice, or null when there's none. Throws when it can't ask. */
export async function askOnce(
	protocol: SpotNoticeProtocol,
	f: Fetch = fetch,
	cache: { name?: string } = {}
): Promise<Notice | null> {
	if (protocol === 'aws-imds') {
		const token = await get(
			f,
			`${METADATA}/latest/api/token`,
			{ 'X-aws-ec2-metadata-token-ttl-seconds': '300' },
			'PUT'
		);
		if (!token.ok) throw new Error(`IMDS token: HTTP ${token.status}`);
		const res = await get(f, `${METADATA}/latest/meta-data/spot/instance-action`, {
			'X-aws-ec2-metadata-token': await token.text()
		});
		// 404 until AWS decides to take the machine back
		if (res.status === 404) return null;
		if (!res.ok) throw new Error(`spot/instance-action: HTTP ${res.status}`);
		const body = (await res.json()) as { action?: unknown; time?: unknown };
		return { action: String(body.action ?? 'terminate').slice(0, 64), at: iso(body.time) };
	}
	if (protocol === 'gcp-metadata') {
		const res = await get(f, `${METADATA}/computeMetadata/v1/instance/preempted`, {
			'Metadata-Flavor': 'Google'
		});
		if (!res.ok) throw new Error(`instance/preempted: HTTP ${res.status}`);
		// "TRUE" once preemption has begun; GCP gives about 30 seconds, and no time
		return (await res.text()).trim().toUpperCase() === 'TRUE'
			? { action: 'preempt', at: null }
			: null;
	}
	// Azure's Scheduled Events: a Preempt event for this machine
	if (cache.name === undefined) {
		const res = await get(
			f,
			`${METADATA}/metadata/instance/compute/name?api-version=2021-02-01&format=text`,
			{ Metadata: 'true' }
		);
		if (!res.ok) throw new Error(`instance name: HTTP ${res.status}`);
		cache.name = (await res.text()).trim();
	}
	const res = await get(f, `${METADATA}/metadata/scheduledevents?api-version=2020-07-01`, {
		Metadata: 'true'
	});
	if (!res.ok) throw new Error(`scheduledevents: HTTP ${res.status}`);
	const body = (await res.json()) as {
		Events?: { EventType?: unknown; Resources?: unknown; NotBefore?: unknown }[];
	};
	const event = (body.Events ?? []).find(
		(e) =>
			e.EventType === 'Preempt' &&
			(!Array.isArray(e.Resources) || !cache.name || e.Resources.includes(cache.name))
	);
	return event ? { action: 'preempt', at: iso(event.NotBefore) } : null;
}

/**
 * The watcher's loop: says it's watching once the metadata service answers,
 * that it can't after a run of failures, and prints the notice when it comes.
 */
export async function runSpotWatch(
	protocol: string | undefined,
	options: {
		fetch?: Fetch;
		print?: (line: string) => void;
		pollMs?: number;
		/** Stops after this many asks (tests). */
		rounds?: number;
	} = {}
) {
	const print = options.print ?? ((line: string) => console.log(line));
	if (!SPOT_NOTICE_PROTOCOLS.includes(protocol as SpotNoticeProtocol)) {
		print(JSON.stringify({ spot: 'unavailable', detail: `Unknown protocol ${protocol}` }));
		return;
	}
	const cache: { name?: string } = {};
	let status: 'starting' | 'watching' | 'unavailable' = 'starting';
	let failures = 0;
	let noticed = false;
	for (let round = 0; options.rounds === undefined || round < options.rounds; round++) {
		try {
			const notice = await askOnce(protocol as SpotNoticeProtocol, options.fetch, cache);
			failures = 0;
			if (status !== 'watching') {
				status = 'watching';
				print(JSON.stringify({ spot: 'watching' }));
			}
			if (notice && !noticed) {
				noticed = true;
				print(JSON.stringify({ spot: 'notice', ...notice }));
			}
		} catch (error) {
			if (++failures >= FAILURES_BEFORE_UNAVAILABLE && status !== 'unavailable') {
				status = 'unavailable';
				const detail = error instanceof Error ? error.message : String(error);
				print(JSON.stringify({ spot: 'unavailable', detail: detail.slice(0, 200) }));
			}
		}
		await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? SPOT_POLL_MS));
	}
}

/** What the watcher printed: a notice, or whether it can watch. */
export function parseSpotLine(
	line: string
): { notice: Notice } | { status: 'watching' | 'unavailable' } | null {
	if (!line.startsWith('{')) return null;
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (parsed?.spot === 'watching' || parsed?.spot === 'unavailable') {
		return { status: parsed.spot };
	}
	if (parsed?.spot !== 'notice') return null;
	return {
		notice: {
			action: typeof parsed.action === 'string' ? parsed.action.slice(0, 64) : 'terminate',
			at: iso(parsed.at)
		}
	};
}

/**
 * Follows the spot watcher's log, from its start, and keeps what it said:
 * the notice, once there is one, which the agent sends with every report.
 */
export class SpotNotices {
	#following: string | null = null;
	#stop: (() => void) | null = null;
	#notice: SpotNotice | null = null;
	#status: 'watching' | 'unavailable' | 'off' = 'off';

	constructor(private runtime: ContainerRuntime) {}

	get notice() {
		return this.#notice;
	}

	get status() {
		return this.#status;
	}

	sync(containers: ManagedContainer[]) {
		const watcher = containers.find(
			(c) => c.labels[LABELS.role] === 'spotwatch' && c.status === 'running'
		);
		if (watcher?.name === this.#following) return;
		this.#stop?.();
		this.#stop = null;
		this.#following = null;
		if (!watcher) {
			// no longer a spot machine (or not yet watched): nothing to report
			this.#notice = null;
			this.#status = 'off';
			return;
		}
		this.#following = watcher.name;
		this.#stop = this.runtime.logs(
			watcher.name,
			0,
			(stream, ts, line) => {
				if (stream !== 'stdout') return;
				const read = parseSpotLine(line);
				if (!read) return;
				if ('status' in read) this.#status = read.status;
				else if (!this.#notice) {
					this.#notice = { ...read.notice, seenAt: iso(ts) ?? new Date().toISOString() };
				}
			},
			() => {
				if (this.#following === watcher.name) {
					this.#following = null;
					this.#stop = null;
				}
			}
		);
	}

	stop() {
		this.#stop?.();
		this.#stop = null;
		this.#following = null;
	}
}
