export interface PollOptions {
	/** Run the callback immediately once (unless the document is hidden). */
	immediate?: boolean;
	/** Document-like visibility source; defaults to `globalThis.document`. */
	doc?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'> | null;
}

/**
 * Runs `fn` on a fixed interval while the page is visible, refreshes once when
 * the tab becomes visible again, skips overlapping runs, and aborts any active
 * signal on cleanup. Returns a teardown function suitable for Svelte `$effect`.
 */
export function startPolling(
	fn: (signal: AbortSignal) => unknown,
	intervalMs: number,
	options: PollOptions = {}
): () => void {
	const doc =
		options.doc !== undefined ? options.doc : typeof document !== 'undefined' ? document : null;

	let stopped = false;
	let inFlight = false;
	let controller = new AbortController();

	const tick = async () => {
		if (stopped || inFlight || doc?.hidden) return;
		inFlight = true;
		controller = new AbortController();
		try {
			await fn(controller.signal);
		} finally {
			inFlight = false;
		}
	};

	if (options.immediate) void tick();

	const timer = setInterval(() => void tick(), intervalMs);
	const onVisibility = () => {
		if (!doc?.hidden) void tick();
	};
	doc?.addEventListener('visibilitychange', onVisibility);

	return () => {
		stopped = true;
		clearInterval(timer);
		controller.abort();
		doc?.removeEventListener('visibilitychange', onVisibility);
	};
}
