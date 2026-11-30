import { describe, expect, it, vi } from 'vitest';
import { sseResponse } from './sse';

describe('sseResponse', () => {
	it('streams events, tolerates writes after abort, and runs cleanup once', async () => {
		const abort = new AbortController();
		const teardown = vi.fn();
		let push: ((msg: unknown) => void) | undefined;

		const res = sseResponse(abort.signal, 'user_1', (sse) => {
			sse.send(': connected\n\n');
			sse.event('ready', { ok: true });
			push = (msg) => sse.data(msg);
			return teardown;
		});
		expect(res.headers.get('content-type')).toBe('text/event-stream');

		const reader = res.body!.getReader();
		const dec = new TextDecoder();
		const first = dec.decode((await reader.read()).value);
		const second = dec.decode((await reader.read()).value);
		expect(first).toBe(': connected\n\n');
		expect(second).toBe('event: ready\ndata: {"ok":true}\n\n');

		push!({ ping: 1 });
		const third = dec.decode((await reader.read()).value);
		expect(third).toBe('data: {"ping":1}\n\n');

		abort.abort();
		expect(teardown).toHaveBeenCalledTimes(1);
		// Writing after close must be a no-op, never throwing Controller is already closed
		expect(() => push!({ ping: 2 })).not.toThrow();
		await reader.cancel();
		expect(teardown).toHaveBeenCalledTimes(1);
	});
});
