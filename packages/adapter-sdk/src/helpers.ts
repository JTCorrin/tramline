import { AdapterError } from './contract';

/** Base error for cloud provider HTTP APIs with HTTP status and provider error code. */
export class ProviderError extends AdapterError {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string | null
	) {
		super(message);
	}
}

/** The hours in an average month, which monthly prices are spread over. */
export const HOURS_PER_MONTH = 730;

/**
 * What a size costs an hour, for providers that bill by the hour up to a
 * monthly cap (Vultr, DigitalOcean, Linode, Lightsail): the hourly rate, or
 * the cap spread over an average month when that's lower, since a machine
 * that runs all month never pays more than the cap. Null when neither is known.
 */
export function cappedHourly(hourly: number | null, monthly: number | null): number | null {
	const fromMonthly = monthly === null ? null : monthly / HOURS_PER_MONTH;
	if (hourly === null) return fromMonthly;
	if (fromMonthly === null) return hourly;
	return Math.min(hourly, fromMonthly);
}

/**
 * Normalizes a node name into a lowercase DNS/VM-safe identifier in linear time.
 */
export function sanitizeMachineName(
	raw: string,
	options: { maxLength?: number; fallback?: string; requireLetterStart?: boolean } = {}
): string {
	const { maxLength = 63, fallback = 'tramline-node', requireLetterStart = true } = options;
	const trim = (value: string) => {
		const start = value.startsWith('-') ? 1 : 0;
		return value.slice(start, value.endsWith('-') ? -1 : undefined);
	};
	const cleaned = trim(raw.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
	if (!cleaned) return fallback.slice(0, maxLength);
	const prefixed = requireLetterStart && !/^[a-z]/.test(cleaned) ? `tl-${cleaned}` : cleaned;
	return trim(prefixed.slice(0, maxLength)) || fallback.slice(0, maxLength);
}

/** Runs `fn` over `items` with at most `concurrency` workers in flight at once. */
export async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T) => Promise<R>
): Promise<R[]> {
	const limit = Math.max(1, Math.min(concurrency, items.length || 1));
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		for (;;) {
			const i = next++;
			if (i >= items.length) return;
			results[i] = await fn(items[i]!);
		}
	};
	await Promise.all(Array.from({ length: limit }, worker));
	return results;
}

export interface PollOptions {
	pollMs: number;
	timeoutMs: number;
	timeoutMessage: string;
	/** Tolerate this many consecutive transient errors before rethrowing (default 2). */
	maxTransientErrors?: number;
	/** Return true if an error is transient (e.g. 5xx or network hiccup). */
	isTransient?: (error: unknown) => boolean;
}

/**
 * Polls `check()` until it returns a non-null result, tolerating brief transient
 * errors and throwing `AdapterError(timeoutMessage)` past `timeoutMs`.
 */
export async function pollUntil<T>(
	check: () => Promise<T | null>,
	options: PollOptions
): Promise<T> {
	const deadline = Date.now() + options.timeoutMs;
	const maxErrors = options.maxTransientErrors ?? 2;
	let consecutiveErrors = 0;
	for (;;) {
		try {
			const value = await check();
			if (value !== null) return value;
			consecutiveErrors = 0;
		} catch (error) {
			const transient = options.isTransient ? options.isTransient(error) : false;
			if (!transient || ++consecutiveErrors > maxErrors) throw error;
		}
		if (Date.now() > deadline) throw new AdapterError(options.timeoutMessage);
		await new Promise((resolve) => setTimeout(resolve, options.pollMs));
	}
}

export interface TtlCacheOptions {
	ttlMs: number;
	failureTtlMs?: number;
	maxEntries?: number;
	now?: () => number;
}

/**
 * Bounded async TTL cache with in-flight promise deduplication.
 */
export class TtlCache<T> {
	readonly #entries = new Map<string, { promise: Promise<T | null>; expiresAt: number }>();
	readonly #ttlMs: number;
	readonly #failureTtlMs: number;
	readonly #maxEntries: number;
	readonly #now: () => number;

	constructor(options: TtlCacheOptions) {
		this.#ttlMs = options.ttlMs;
		this.#failureTtlMs = options.failureTtlMs ?? options.ttlMs;
		this.#maxEntries = options.maxEntries ?? 100;
		this.#now = options.now ?? Date.now;
	}

	get(key: string, load: () => Promise<T | null>): Promise<T | null> {
		const cached = this.#entries.get(key);
		if (cached && cached.expiresAt > this.#now()) return cached.promise;
		if (!this.#entries.has(key) && this.#entries.size >= this.#maxEntries) {
			const oldest = this.#entries.keys().next().value;
			if (oldest !== undefined) this.#entries.delete(oldest);
		}
		const entry = { promise: load(), expiresAt: Infinity };
		this.#entries.set(key, entry);
		void entry.promise.then(
			(value) => {
				entry.expiresAt = this.#now() + (value !== null ? this.#ttlMs : this.#failureTtlMs);
			},
			() => {
				entry.expiresAt = this.#now() + this.#failureTtlMs;
			}
		);
		return entry.promise;
	}
}
