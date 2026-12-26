import type { Canvas, Environment, StagedChanges } from '@tramline/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/project/prj_1') } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/forms.js', () => ({ reportError: vi.fn() }));

const { Workspace } = await import('./workspace.svelte');
const { reportError } = await import('#lib/forms.js');

const canvas = (status: string) => ({ services: [{ id: 'svc_1', status }] }) as unknown as Canvas;
const changes = { count: 0 } as unknown as StagedChanges;

/** A fake EventSource: the test drops the stream and brings it back. */
class FakeStream {
	static last: FakeStream;
	onmessage: ((m: MessageEvent) => void) | null = null;
	onerror: (() => void) | null = null;
	onopen: (() => void) | null = null;
	constructor() {
		FakeStream.last = this;
	}
	close() {}
}

function setup() {
	vi.stubGlobal('EventSource', FakeStream);
	const workspace = new Workspace({
		project: { id: 'prj_1' } as never,
		environments: [{ id: 'env_1' }] as never,
		environmentId: 'env_1',
		canvas: canvas('deploying'),
		changes
	});
	return workspace;
}

/** The API, as the browser sees it: these answers in turn, a thrown error for a dropped request. */
function serve(...answers: ('down' | string)[]) {
	const fetch = vi.fn(async (input: string | URL | Request) => {
		const url = String(input);
		if (url.includes('/environments?')) return Response.json([{ id: 'env_1' }]);
		const next = url.endsWith('/canvas') ? answers.shift() : 'changes';
		if (next === 'down') throw new TypeError('Failed to fetch');
		return Response.json(next === 'changes' ? changes : canvas(next!));
	});
	vi.stubGlobal('fetch', fetch);
	return fetch;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe('the workspace', () => {
	it('looks again when the network cuts a refresh short, quietly', async () => {
		vi.useFakeTimers();
		const workspace = setup();
		serve('down', 'down', 'active');
		await workspace.refresh();
		expect(workspace.canvas.services[0]!.status).toBe('deploying');
		await vi.advanceTimersByTimeAsync(1_000);
		expect(workspace.canvas.services[0]!.status).toBe('deploying');
		// waits longer each time
		await vi.advanceTimersByTimeAsync(1_999);
		expect(workspace.canvas.services[0]!.status).toBe('deploying');
		const version = workspace.version;
		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() => expect(workspace.canvas.services[0]!.status).toBe('active'));
		// what the panels show may be behind too: they reload
		expect(workspace.version).toBe(version + 1);
		expect(reportError).not.toHaveBeenCalled();
	});

	it('reports an error the server gave, and doesn’t keep asking', async () => {
		vi.useFakeTimers();
		const workspace = setup();
		const fetch = vi.fn(async () =>
			Response.json({ error: { code: 'forbidden', message: 'No' } }, { status: 403 })
		);
		vi.stubGlobal('fetch', fetch);
		await workspace.refresh();
		expect(reportError).toHaveBeenCalledOnce();
		const calls = fetch.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fetch.mock.calls.length).toBe(calls);
	});

	it('opens a new environment even when the network drops the requests after it', async () => {
		vi.useFakeTimers();
		const workspace = setup();
		const created = { id: 'env_2', name: 'staging' } as Environment;
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				throw new TypeError('Failed to fetch');
			})
		);
		await workspace.openEnvironment(created);
		expect(workspace.environment).toEqual(created);
		expect(reportError).not.toHaveBeenCalled();

		serve('undeployed');
		await vi.advanceTimersByTimeAsync(1_000);
		await vi.waitFor(() => expect(workspace.canvas.services[0]!.status).toBe('undeployed'));
	});

	it('asks for the list of environments again when the network cut it short', async () => {
		vi.useFakeTimers();
		const workspace = setup();
		workspace.connect();
		let down = true;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: string | URL | Request) => {
				if (down) throw new TypeError('Failed to fetch');
				const url = String(input);
				if (url.includes('/environments?'))
					return Response.json([{ id: 'env_1' }, { id: 'env_2' }]);
				return Response.json(url.endsWith('/canvas') ? canvas('active') : changes);
			})
		);
		// someone else made one
		const event = { type: 'environments', projectId: 'prj_1' };
		FakeStream.last.onmessage!({ data: JSON.stringify(event) } as MessageEvent);
		await vi.advanceTimersByTimeAsync(100);
		expect(workspace.environments).toHaveLength(1);
		down = false;
		await vi.advanceTimersByTimeAsync(2_000);
		await vi.waitFor(() => expect(workspace.environments).toHaveLength(2));
		expect(reportError).not.toHaveBeenCalled();
	});

	it('catches up when the event stream comes back after dropping', async () => {
		const workspace = setup();
		const disconnect = workspace.connect();
		const fetch = serve('active');
		const stream = FakeStream.last;
		// the first connection needs nothing: the page has just loaded
		stream.onopen!();
		expect(fetch).not.toHaveBeenCalled();
		const version = workspace.version;
		stream.onerror!();
		stream.onopen!();
		await vi.waitFor(() => expect(workspace.canvas.services[0]!.status).toBe('active'));
		expect(workspace.version).toBe(version + 1);
		disconnect();
	});
});
