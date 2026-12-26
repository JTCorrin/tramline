import Docker from 'dockerode';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { DockerRuntime } from './docker';
import { BELIEVED_MS, Inspections } from './inspections';

const summary = (status = 'Up 3 hours', extra: object = {}) =>
	({
		Id: 'c1',
		Names: ['/tl-api'],
		State: 'running',
		Status: status,
		NetworkSettings: { Networks: { env: { IPAddress: '172.18.0.2' } } },
		...extra
	}) as unknown as Docker.ContainerInfo;

describe('remembering what Docker said about containers', () => {
	function setup() {
		let now = 0;
		let asked = 0;
		const kept = new Inspections<number>(() => now);
		return {
			kept,
			look: (s: Docker.ContainerInfo) => kept.of(s, async () => ++asked),
			later: (ms: number) => (now += ms)
		};
	}

	it('asks once while the list says the same, and again after a minute', async () => {
		const { look, later } = setup();
		expect(await look(summary())).toBe(1);
		later(2_000);
		expect(await look(summary())).toBe(1);
		later(BELIEVED_MS);
		expect(await look(summary())).toBe(2);
	});

	it('asks when a container restarted, stopped or joined a network', async () => {
		const { look } = setup();
		await look(summary());
		// back up before the next look, so its state is the same: only the time gives it away
		expect(await look(summary('Up 1 second'))).toBe(2);
		expect(await look(summary('Up 1 second'))).toBe(3);
		expect(await look(summary('Up Less than a second'))).toBe(4);
		expect(await look(summary('Exited (1) 2 minutes ago', { State: 'exited' }))).toBe(5);
		expect(
			await look(summary('Up 3 hours', { NetworkSettings: { Networks: { env: {}, mesh: {} } } }))
		).toBe(6);
	});

	it('always asks an engine that leaves out how long a container has been up', async () => {
		const { look } = setup();
		await look(summary(''));
		expect(await look(summary(''))).toBe(2);
	});

	it('forgets containers that are gone, and one it could not ask about', async () => {
		const { kept, look } = setup();
		await look(summary());
		kept.keepOnly([]);
		expect(await look(summary())).toBe(2);
		await expect(
			kept.of(summary('Up 4 hours'), () => Promise.reject(new Error('busy')))
		).rejects.toThrow('busy');
		expect(await look(summary('Up 4 hours'))).toBe(3);
	});
});

describe('listing containers', () => {
	let server: http.Server | undefined;
	afterEach(() => void server?.close());

	/** A daemon with one container, which counts how often it's inspected. */
	async function daemon() {
		const state = { listed: summary(), startedAt: '2026-01-01T00:00:00Z', restarts: 0, asked: 0 };
		server = http.createServer((req, res) => {
			const json = (value: unknown) => {
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify(value));
			};
			if (req.url!.includes('/containers/json')) return json([state.listed]);
			if (req.url!.includes('/images/')) return json({ RepoDigests: ['nginx@sha256:1'] });
			state.asked++;
			json({
				Name: '/tl-api',
				Config: { Labels: { a: 'b' } },
				State: { Running: true, Status: 'running', ExitCode: 0, StartedAt: state.startedAt },
				RestartCount: state.restarts,
				Image: 'sha256:1',
				NetworkSettings: { Networks: { env: { IPAddress: '172.18.0.2' } } }
			});
		});
		await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		return { state, runtime: new DockerRuntime(new Docker({ host: '127.0.0.1', port })) };
	}

	it('gives details and addresses without inspecting every time, and sees a restart', async () => {
		const { state, runtime } = await daemon();
		const [first] = await runtime.list();
		expect(first).toMatchObject({
			name: 'tl-api',
			status: 'running',
			restartCount: 0,
			imageDigest: 'nginx@sha256:1',
			addresses: { env: '172.18.0.2' }
		});
		expect(await runtime.list()).toEqual([first]);
		expect(state.asked).toBe(1);

		Object.assign(state, {
			listed: summary('Up 1 second', {
				NetworkSettings: { Networks: { env: { IPAddress: '172.18.0.9' } } }
			}),
			startedAt: '2026-01-02T00:00:00Z',
			restarts: 1
		});
		expect(await runtime.list()).toMatchObject([
			{ restartCount: 1, startedAt: '2026-01-02T00:00:00Z', addresses: { env: '172.18.0.9' } }
		]);
	});
});
