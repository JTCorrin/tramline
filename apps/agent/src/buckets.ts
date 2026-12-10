import type { BucketReport, DesiredContainer, DesiredState } from '@tramline/contracts';
import type { ContainerRuntime, ManagedContainer } from './runtime';

/** Garage's CLI in its image, which has no shell: every command runs it directly. */
const GARAGE = '/garage';
/** Every key the agent loads is named this, so they're easy to tell apart in Garage. */
const KEY_NAME = 'tramline';
/** A full check (keys there, usage) at least this often, besides whenever what's wanted changes. */
export const RECHECK_MS = 60_000;
/** Garage takes a moment to start: failures before then aren't reported as errors. */
export const STARTUP_GRACE_MS = 60_000;

const KEY_ID = /^GK[0-9a-f]{24}$/;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The keys in `garage key list`'s table: their IDs, each first on its line. */
export function parseKeyList(output: string) {
	const ids = new Set<string>();
	for (const line of output.split('\n')) {
		const first = line.trim().split(/\s+/)[0] ?? '';
		if (KEY_ID.test(first)) ids.add(first);
	}
	return ids;
}

const UNITS: Record<string, number> = {
	B: 1,
	KB: 1e3,
	MB: 1e6,
	GB: 1e9,
	TB: 1e12,
	PB: 1e15,
	KIB: 1024,
	MIB: 1024 ** 2,
	GIB: 1024 ** 3,
	TIB: 1024 ** 4,
	PIB: 1024 ** 5
};

/** A size as Garage prints it, e.g. `12.3 MB` or `1.1 MiB`, in bytes (rounded). */
export function parseSize(text: string): number | null {
	const match = /^([\d.]+)\s*([KMGTP]i?B|B)$/i.exec(text.trim());
	if (!match) return null;
	const unit = UNITS[match[2]!.toUpperCase()];
	const value = Number(match[1]);
	return unit && Number.isFinite(value) ? Math.round(value * unit) : null;
}

/**
 * What `garage bucket info` says a bucket holds. Objects are counted
 * exactly; its size is the one printed for people (`Size: 1.2 MB (1.1 MiB)`),
 * so close, not exact.
 */
export function parseBucketInfo(output: string) {
	let objects: number | null = null;
	let bytes: number | null = null;
	for (const line of output.split('\n')) {
		const [label, ...rest] = line.split(':');
		const value = rest.join(':').trim();
		const name = label!.trim().toLowerCase();
		if (name === 'objects' && /^\d+$/.test(value)) objects = Number(value);
		if (name === 'size') bytes = parseSize(value.split('(')[0]!);
	}
	return { objects, bytes };
}

interface Loaded {
	/** What was wanted when it was last checked: the container, the bucket and its keys. */
	signature: string;
	at: number;
	report: BucketReport;
}

/**
 * Loads a self-hosted bucket's keys into its Garage: Tramline makes them
 * and sends them in the desired state, and the agent runs Garage's CLI
 * inside the container to make the bucket, import each key, let it read and
 * write the bucket (only), and delete keys no longer wanted. It reports
 * which keys Garage has, which is what a deploy waiting for one waits on.
 */
export class BucketKeeper {
	#loaded = new Map<string, Loaded>();

	constructor(
		private runtime: Pick<ContainerRuntime, 'exec'>,
		private options: { now?: () => number; log?: (line: string) => void } = {}
	) {}

	get report(): BucketReport[] {
		return [...this.#loaded.values()].map((l) => l.report);
	}

	/** Brings each running Garage container in line with what's wanted. */
	async sync(desired: DesiredState, containers: ManagedContainer[]) {
		const now = this.options.now?.() ?? Date.now();
		const running = new Map(
			containers.filter((c) => c.status === 'running').map((c) => [c.name, c])
		);
		const wanted = desired.containers.filter((c) => c.bucket && running.has(c.name));
		for (const name of this.#loaded.keys()) {
			if (!wanted.some((c) => c.name === name)) this.#loaded.delete(name);
		}
		for (const spec of wanted) {
			const container = running.get(spec.name)!;
			const signature = JSON.stringify([
				container.startedAt,
				spec.bucket!.name,
				spec.bucket!.keys.map((k) => k.id)
			]);
			const last = this.#loaded.get(spec.name);
			if (last && last.signature === signature && now - last.at < RECHECK_MS) continue;
			const report = await this.#load(spec, container, now);
			this.#loaded.set(spec.name, {
				// a failure is tried again next time round
				signature: report.ready ? signature : '',
				at: now,
				report
			});
		}
	}

	async #load(
		spec: DesiredContainer,
		container: ManagedContainer,
		now: number
	): Promise<BucketReport> {
		const bucket = spec.bucket!;
		const base = {
			container: spec.name,
			deploymentId: spec.deploymentId,
			bucket: bucket.name,
			keys: [] as string[],
			objects: null,
			bytes: null
		};
		const garage = async (...args: string[]) => {
			const { exitCode, output } = await this.runtime.exec(spec.name, [GARAGE, ...args]);
			return { ok: exitCode === 0, output: output.trim() };
		};
		const fail = (step: string, output: string) => {
			throw new Error(`${step}: ${output.split('\n').at(-1) || 'Garage gave no reason'}`);
		};
		try {
			let info = await garage('bucket', 'info', bucket.name);
			if (!info.ok) {
				const made = await garage('bucket', 'create', bucket.name);
				if (!made.ok) fail(`making bucket ${bucket.name}`, made.output);
				info = await garage('bucket', 'info', bucket.name);
				if (!info.ok) fail(`reading bucket ${bucket.name}`, info.output);
			}
			const listed = await garage('key', 'list');
			if (!listed.ok) fail('listing keys', listed.output);
			const present = parseKeyList(listed.output);
			const keys: string[] = [];
			for (const key of bucket.keys) {
				if (!present.has(key.id)) {
					const imported = await garage(
						'key',
						'import',
						'--yes',
						'-n',
						KEY_NAME,
						key.id,
						key.secret
					);
					if (!imported.ok) fail(`loading key ${key.id}`, imported.output);
				}
				// again each time: cheap, and it puts back a permission taken away by hand
				const allowed = await garage(
					'bucket',
					'allow',
					'--read',
					'--write',
					bucket.name,
					'--key',
					key.id
				);
				if (!allowed.ok) fail(`letting key ${key.id} use ${bucket.name}`, allowed.output);
				keys.push(key.id);
			}
			const wanted = new Set(bucket.keys.map((k) => k.id));
			for (const id of present) {
				if (wanted.has(id)) continue;
				const deleted = await garage('key', 'delete', '--yes', id);
				if (!deleted.ok) fail(`deleting key ${id}`, deleted.output);
				this.options.log?.(`bucket ${bucket.name}: deleted key ${id}`);
			}
			return { ...base, ...parseBucketInfo(info.output), keys, ready: true, error: null };
		} catch (error) {
			const started = container.startedAt ? Date.parse(container.startedAt) : now;
			const starting = now - started < STARTUP_GRACE_MS;
			return {
				...base,
				// keys it can't confirm aren't reported: a deploy waits for them
				ready: false,
				error: starting ? null : errorMessage(error)
			};
		}
	}
}
