import { AppError } from './errors';

const HEARTBEAT_MS = 25_000;
const MAX_TOTAL_STREAMS = 500;
const MAX_STREAMS_PER_USER = 25;

let activeTotal = 0;
const activeByOwner = new Map<string, number>();

export interface SseWriter {
	send: (chunk: string) => void;
	data: (payload: unknown) => void;
	event: (name: string, payload: unknown) => void;
}

/**
 * Creates a bounded, leak-free Server-Sent Events Response with automatic
 * heartbeat, safe enqueue/close guards, and per-owner + global connection caps.
 */
export function sseResponse(
	signal: AbortSignal,
	ownerKey: string,
	setup: (writer: SseWriter) => (() => void) | void
): Response {
	const ownerCount = activeByOwner.get(ownerKey) ?? 0;
	if (activeTotal >= MAX_TOTAL_STREAMS || ownerCount >= MAX_STREAMS_PER_USER) {
		throw new AppError('conflict', 'Too many open event streams');
	}
	activeTotal++;
	activeByOwner.set(ownerKey, ownerCount + 1);

	const encoder = new TextEncoder();
	let closed = false;
	let released = false;
	let teardown: (() => void) | undefined;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let onAbort: (() => void) | undefined;

	const release = () => {
		if (released) return;
		released = true;
		closed = true;
		if (heartbeat) clearInterval(heartbeat);
		if (onAbort) signal.removeEventListener('abort', onAbort);
		try {
			teardown?.();
		} catch (error) {
			console.error('[sse] cleanup error', error);
		}
		activeTotal = Math.max(0, activeTotal - 1);
		const remaining = (activeByOwner.get(ownerKey) ?? 1) - 1;
		if (remaining <= 0) activeByOwner.delete(ownerKey);
		else activeByOwner.set(ownerKey, remaining);
	};

	const stream = new ReadableStream({
		start(controller) {
			const safeClose = () => {
				if (closed) return;
				release();
				try {
					controller.close();
				} catch {
					// already closed
				}
			};
			const send = (text: string) => {
				if (closed) return;
				try {
					controller.enqueue(encoder.encode(text));
				} catch {
					safeClose();
				}
			};
			const writer: SseWriter = {
				send,
				data: (payload) => send(`data: ${JSON.stringify(payload)}\n\n`),
				event: (name, payload) => send(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`)
			};
			heartbeat = setInterval(() => send(': ping\n\n'), HEARTBEAT_MS);
			onAbort = safeClose;
			signal.addEventListener('abort', onAbort, { once: true });
			try {
				teardown = setup(writer) ?? undefined;
			} catch (error) {
				release();
				throw error;
			}
			if (signal.aborted) safeClose();
		},
		cancel: release
	});

	return new Response(stream, {
		headers: {
			'content-type': 'text/event-stream',
			'cache-control': 'no-cache',
			connection: 'keep-alive'
		}
	});
}
