import { describe, expect, it } from 'vitest';
import { ensureSpotWatch } from './converge/sidecars';
import { askOnce, parseSpotLine, runSpotWatch, SpotNotices, spotWatchName } from './spotwatch';
import { FakeRuntime } from './testing';

/** A metadata service that answers by path; anything else is a 404. */
function metadata(routes: Record<string, (init: RequestInit) => Response>) {
	const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
	const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = String(input);
		calls.push({
			url,
			method: init.method ?? 'GET',
			headers: (init.headers ?? {}) as Record<string, string>
		});
		const path = url.replace('http://169.254.169.254', '');
		const route = routes[path];
		return route ? route(init) : new Response('not found', { status: 404 });
	}) as typeof fetch;
	return { f, calls };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe('spot notices from the metadata service', () => {
	it("reads AWS's instance-action with an IMDSv2 token, and nothing before it", async () => {
		let action: unknown = null;
		const { f, calls } = metadata({
			'/latest/api/token': (init) =>
				init.method === 'PUT' ? new Response('tok-1') : new Response('', { status: 405 }),
			'/latest/meta-data/spot/instance-action': (init) =>
				(init.headers as Record<string, string>)['X-aws-ec2-metadata-token'] !== 'tok-1'
					? new Response('', { status: 401 })
					: action
						? json(action)
						: new Response('', { status: 404 })
		});
		expect(await askOnce('aws-imds', f)).toBeNull();
		action = { action: 'terminate', time: '2026-12-06T15:00:00Z' };
		expect(await askOnce('aws-imds', f)).toEqual({
			action: 'terminate',
			at: '2026-12-06T15:00:00.000Z'
		});
		expect(calls[0]).toMatchObject({
			method: 'PUT',
			headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '300' }
		});
	});

	it("reads GCP's preempted flag, which comes without a time", async () => {
		let preempted = 'FALSE';
		const { f, calls } = metadata({
			'/computeMetadata/v1/instance/preempted': () => new Response(preempted)
		});
		expect(await askOnce('gcp-metadata', f)).toBeNull();
		preempted = 'TRUE\n';
		expect(await askOnce('gcp-metadata', f)).toEqual({ action: 'preempt', at: null });
		expect(calls[0]!.headers).toEqual({ 'Metadata-Flavor': 'Google' });
	});

	it("reads Azure's Preempt event for this machine, not another's", async () => {
		let events: unknown[] = [];
		const { f } = metadata({
			'/metadata/instance/compute/name?api-version=2021-02-01&format=text': () =>
				new Response('web-1a2b'),
			'/metadata/scheduledevents?api-version=2020-07-01': () => json({ Events: events })
		});
		const cache = {};
		expect(await askOnce('azure-scheduled-events', f, cache)).toBeNull();
		events = [
			{ EventType: 'Freeze', Resources: ['web-1a2b'], NotBefore: 'Sun, 06 Dec 2026 15:00:00 GMT' },
			{ EventType: 'Preempt', Resources: ['other-vm'], NotBefore: 'Sun, 06 Dec 2026 15:00:00 GMT' }
		];
		expect(await askOnce('azure-scheduled-events', f, cache)).toBeNull();
		events.push({
			EventType: 'Preempt',
			Resources: ['web-1a2b'],
			NotBefore: 'Sun, 06 Dec 2026 15:00:30 GMT'
		});
		expect(await askOnce('azure-scheduled-events', f, cache)).toEqual({
			action: 'preempt',
			at: '2026-12-06T15:00:30.000Z'
		});
	});

	it('throws when the metadata service fails, so the watcher can tell', async () => {
		const { f } = metadata({
			'/computeMetadata/v1/instance/preempted': () => new Response('', { status: 500 })
		});
		await expect(askOnce('gcp-metadata', f)).rejects.toThrow('HTTP 500');
	});
});

describe('the spot watcher', () => {
	it('says it is watching, then prints the notice once', async () => {
		let preempted = 'FALSE';
		let asks = 0;
		const { f } = metadata({
			'/computeMetadata/v1/instance/preempted': () => {
				if (++asks === 3) preempted = 'TRUE';
				return new Response(preempted);
			}
		});
		const lines: string[] = [];
		await runSpotWatch('gcp-metadata', {
			fetch: f,
			print: (l) => lines.push(l),
			pollMs: 0,
			rounds: 5
		});
		expect(lines.map((l) => parseSpotLine(l))).toEqual([
			{ status: 'watching' },
			{ notice: { action: 'preempt', at: null } }
		]);
	});

	it('says it is unavailable after a run of failures, and an unknown protocol at once', async () => {
		const { f } = metadata({});
		const lines: string[] = [];
		await runSpotWatch('aws-imds', { fetch: f, print: (l) => lines.push(l), pollMs: 0, rounds: 7 });
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0]!)).toMatchObject({ spot: 'unavailable' });

		const other: string[] = [];
		await runSpotWatch('ibm', { print: (l) => other.push(l) });
		expect(JSON.parse(other[0]!)).toEqual({ spot: 'unavailable', detail: 'Unknown protocol ibm' });
	});

	it('ignores lines that are not its own', () => {
		expect(parseSpotLine('starting')).toBeNull();
		expect(parseSpotLine('{"spot":"maybe"}')).toBeNull();
		expect(parseSpotLine('{broken')).toBeNull();
		expect(parseSpotLine('{"spot":"notice","action":"stop","at":"nonsense"}')).toEqual({
			notice: { action: 'stop', at: null }
		});
	});
});

describe('the spot watcher container', () => {
	it('runs on a spot machine only, on the host network with nothing mounted, and goes with the notice', async () => {
		const runtime = new FakeRuntime();
		const log = () => {};
		const list = () => runtime.list();
		await ensureSpotWatch(runtime, 'n1', 'tramline/agent:1', null, await list(), log);
		expect(runtime.containers.size).toBe(0);

		await ensureSpotWatch(runtime, 'n1', 'tramline/agent:1', 'aws-imds', await list(), log);
		const watcher = runtime.containers.get(spotWatchName('n1'))!;
		expect(watcher.spec).toMatchObject({
			cmd: ['spotwatch', 'aws-imds'],
			network: 'host',
			binds: [],
			security: { capabilities: [], readOnlyRootFilesystem: true }
		});
		// unchanged: left running
		runtime.calls = [];
		await ensureSpotWatch(runtime, 'n1', 'tramline/agent:1', 'aws-imds', await list(), log);
		expect(runtime.calls.filter((c) => c.startsWith('run') || c.startsWith('remove'))).toEqual([]);

		// the agent reads what it prints, from its start
		const notices = new SpotNotices(runtime);
		notices.sync(await list());
		const follower = runtime.followers.get(spotWatchName('n1'))!;
		expect(follower.since).toBe(0);
		follower.onLine('stdout', '2026-12-06T15:00:00.000Z', '{"spot":"watching"}');
		expect(notices).toMatchObject({ status: 'watching', notice: null });
		follower.onLine(
			'stdout',
			'2026-12-06T15:00:05.000Z',
			'{"spot":"notice","action":"terminate","at":"2026-12-06T15:02:00Z"}'
		);
		expect(notices.notice).toEqual({
			action: 'terminate',
			at: '2026-12-06T15:02:00.000Z',
			seenAt: '2026-12-06T15:00:05.000Z'
		});

		// no longer a spot machine: the watcher goes, and so does the notice
		await ensureSpotWatch(runtime, 'n1', 'tramline/agent:1', null, await list(), log);
		expect(runtime.containers.size).toBe(0);
		notices.sync(await list());
		expect(notices).toMatchObject({ status: 'off', notice: null });
	});
});
