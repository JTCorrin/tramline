import type { AgentHello, AgentReport, DesiredState, LogLine } from '@tramline/contracts';
import { selfSignedCertificate } from './tls';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync } from 'node:zlib';
import { Agent } from './agent';
import { encrypt } from './backups';
import { ControlPlane, ControlPlaneError } from './client';
import { HELPER_NAME, SelfUpdater } from './self-update';
import { desiredState, FakeRuntime, imageArchive, fakeTools, stateDirWithTools } from './testing';

function fakeClient(desired: (DesiredState | null)[] = []) {
	const calls = {
		hellos: [] as AgentHello[],
		reports: [] as AgentReport[],
		logs: [] as LogLine[][]
	};
	return {
		calls,
		client: {
			hello: vi.fn(async (hello: AgentHello) => {
				calls.hellos.push(hello);
				return { nodeId: 'node_1', name: 'local' };
			}),
			desired: vi.fn(async () => desired.shift() ?? null),
			report: vi.fn(async (report: AgentReport) => {
				calls.reports.push(report);
			}),
			logs: vi.fn(async (lines: LogLine[]) => {
				calls.logs.push(lines);
			})
		}
	};
}

const agentWith = (runtime: FakeRuntime, client: ReturnType<typeof fakeClient>['client']) =>
	new Agent({
		runtime,
		client,
		stateDir: mkdtempSync(path.join(tmpdir(), 'tramline-agent-')),
		version: 'test',
		log: () => {}
	});

describe('Agent', () => {
	it('says hello, converges to the desired state and reports containers', async () => {
		const runtime = new FakeRuntime();
		const { client, calls } = fakeClient([desiredState()]);
		const agent = agentWith(runtime, client);

		await agent.hello();
		expect(calls.hellos[0]).toMatchObject({
			protocol: 1,
			docker: { version: '27.0.0' },
			dockerError: null,
			gpuRuntime: false
		});

		await agent.sync();
		expect(runtime.containers.has('tl-dep_1-0')).toBe(true);
		expect(client.desired).toHaveBeenCalledWith(null, expect.any(AbortSignal));

		await agent.tick();
		expect(calls.reports.at(-1)).toMatchObject({
			revision: desiredState().revision,
			dockerError: null,
			containers: [{ name: 'tl-dep_1-0', state: 'running', deploymentId: 'dep_1' }]
		});

		await agent.sync(); // nothing changed (long-poll timed out)
		expect(client.desired).toHaveBeenLastCalledWith(
			desiredState().revision,
			expect.any(AbortSignal)
		);
	});

	it('notes the images its workloads run, and only logs a cleanup that fails', async () => {
		const runtime = new FakeRuntime();
		const { client, calls } = fakeClient([desiredState()]);
		const stateDir = mkdtempSync(path.join(tmpdir(), 'tramline-agent-'));
		const logs: string[] = [];
		const agent = new Agent({
			runtime,
			client,
			stateDir,
			version: 'test',
			log: (m) => logs.push(m)
		});
		await agent.hello();
		await agent.sync();
		runtime.imageId = async () => {
			throw new Error('Docker went away');
		};
		await agent.tick();
		const ledger = JSON.parse(readFileSync(path.join(stateDir, 'images.json'), 'utf8'));
		expect(Object.keys(ledger)).toEqual([runtime.containers.get('tl-dep_1-0')!.imageId]);
		expect(logs).toContain('cleaning up images failed: Docker went away');
		// the report went out regardless
		expect(calls.reports.at(-1)!.containers).toHaveLength(1);
	});

	it('hands out certificates, and says until when each lasts', async () => {
		const runtime = new FakeRuntime();
		const desired = desiredState();
		desired.certificates = [{ host: 'mail.example.com', containers: ['tl-dep_1-0'] }];
		const { client, calls } = fakeClient([desired]);
		const agent = agentWith(runtime, client);
		await agent.hello();
		expect(calls.hellos[0]!.features).toContain('certificates');
		await agent.sync();
		await agent.tick();
		expect(calls.reports.at(-1)!.certificates).toEqual([
			{ host: 'mail.example.com', expiresAt: null }
		]);
		const { cert, key } = selfSignedCertificate(['mail.example.com']);
		runtime.execOutput.set('mail.example.com', cert + key);
		// the ingress isn't asked again for a few seconds
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
		await agent.tick();
		vi.restoreAllMocks();
		expect(calls.reports.at(-1)!.certificates![0]!.expiresAt).not.toBeNull();
		await vi.waitFor(() => expect(runtime.archives.has('tl-dep_1-0:/')).toBe(true));
	});

	it('reports Docker outages and says hello again when Docker comes back', async () => {
		const runtime = new FakeRuntime();
		const { client, calls } = fakeClient([desiredState()]);
		const agent = agentWith(runtime, client);
		await agent.hello();
		await agent.sync();

		runtime.down = true;
		await agent.tick();
		expect(calls.reports.at(-1)).toMatchObject({
			containers: [],
			dockerError: expect.stringContaining('Docker is unavailable')
		});

		runtime.down = false;
		await agent.tick();
		expect(calls.hellos).toHaveLength(2);
		expect(calls.reports.at(-1)!.dockerError).toBeNull();
	});

	it('does not converge while Docker is down', async () => {
		const runtime = new FakeRuntime();
		runtime.down = true;
		const { client, calls } = fakeClient([desiredState()]);
		const agent = agentWith(runtime, client);
		await agent.hello();
		expect(calls.hellos[0]).toMatchObject({
			docker: null,
			dockerError: expect.stringContaining('ENOENT')
		});
		await agent.sync();
		expect(runtime.containers.size).toBe(0);
	});

	it('keeps going when its token is rejected, asking for a fresh token first', async () => {
		const runtime = new FakeRuntime();
		const { client } = fakeClient();
		client.desired
			.mockRejectedValueOnce(new ControlPlaneError(401, 'Unknown agent token'))
			.mockResolvedValue(null);
		const onUnauthorized = vi.fn();
		const agent = new Agent({
			runtime,
			client,
			stateDir: mkdtempSync(path.join(tmpdir(), 'tramline-agent-')),
			version: 'test',
			reportIntervalMs: 10,
			unauthorizedBackoffMs: 10,
			onUnauthorized,
			log: () => {}
		});
		await agent.start();
		await vi.waitFor(() => expect(client.desired.mock.calls.length).toBeGreaterThan(2));
		expect(onUnauthorized).toHaveBeenCalledOnce();
		expect(agent.stopped).toBe(false);
		agent.stop();
		expect(agent.stopped).toBe(true);
	});
});

describe('Agent bucket relay', () => {
	it('says it can relay object browser requests, and answers each', async () => {
		const runtime = new FakeRuntime();
		const request = {
			id: 'brq_00000001',
			container: 'tl-dep_g-0',
			network: 'tl-env_1',
			method: 'GET' as const,
			path: '/tl-files',
			port: 3900,
			headers: {},
			body: null
		};
		const { client, calls } = fakeClient([{ ...desiredState(), bucketRequests: [request] }]);
		const answerBucket = vi.fn(async () => {});
		await agentWith(runtime, client).hello();
		expect(calls.hellos[0]!.features).not.toContain('bucket-relay');
		const agent = new Agent({
			runtime,
			client: { ...client, answerBucket },
			stateDir: mkdtempSync(path.join(tmpdir(), 'tramline-agent-')),
			version: 'test',
			log: () => {},
			bucketRelay: { image: 'tramline-agent:test' }
		});
		await agent.hello();
		expect(calls.hellos[1]!.features).toContain('bucket-relay');
		await agent.sync();
		await vi.waitFor(() =>
			expect(answerBucket).toHaveBeenCalledWith('brq_00000001', {
				ok: false,
				error: "tl-dep_g-0 isn't a bucket this node runs"
			})
		);
	});
});

describe('Agent backups to a self-hosted bucket', () => {
	it('moves them through its relay, only to a bucket it can reach', async () => {
		const runtime = new FakeRuntime();
		const job = {
			id: 'bak_1',
			kind: 'volume' as const,
			container: null,
			volume: 'tl-vol_1',
			url: 'http://files.production.tramline.internal:3900/tl-files/bak_1',
			key: randomBytes(32).toString('base64'),
			via: { network: 'tl-env_9', container: 'tl-link-env_9-svc_b', port: 3900 }
		};
		const { client, calls } = fakeClient([{ ...desiredState(), backups: [job] }]);
		const agent = new Agent({
			runtime,
			client,
			stateDir: mkdtempSync(path.join(tmpdir(), 'tramline-agent-')),
			version: 'test',
			log: () => {},
			bucketRelay: { image: 'tramline-agent:test' }
		});
		await agent.hello();
		await agent.sync();
		await agent.tick();
		await vi.waitFor(() =>
			expect(agent.jobs.backup.get('bak_1')).toMatchObject({
				state: 'failed',
				error: "tl-link-env_9-svc_b isn't a bucket this node can reach"
			})
		);
		expect(calls.hellos[0]!.features).toContain('bucket-relay');
	});
});

describe('Agent self-update', () => {
	const image = {
		containerId: 'c'.repeat(64),
		reference: 'ghcr.io/jtcorrin/tramline-agent:latest',
		id: 'sha256:old',
		socketBind: '/var/run/docker.sock:/var/run/docker.sock'
	};

	it('says it can update only when it knows its own container, and which image it runs', async () => {
		const runtime = new FakeRuntime();
		const { client, calls } = fakeClient();
		await agentWith(runtime, client).hello();
		expect(calls.hellos[0]!.features).not.toContain('self-update');
		expect(calls.hellos[0]!.image).toBeNull();

		const stateDir = mkdtempSync(path.join(tmpdir(), 'tramline-agent-'));
		const agent = new Agent({
			runtime,
			client,
			stateDir,
			version: 'test',
			log: () => {},
			selfUpdate: new SelfUpdater(runtime, { stateDir, image, log: () => {} })
		});
		await agent.hello();
		expect(calls.hellos[1]!.features).toContain('self-update');
		expect(calls.hellos[1]!.image).toEqual({ reference: image.reference, id: 'sha256:old' });
	});

	it('runs the update the desired state asks for and reports how it went', async () => {
		const runtime = new FakeRuntime();
		runtime.images.set(image.reference, { id: 'sha256:new', created: 1 });
		const { client, calls } = fakeClient([{ ...desiredState(), agentUpdate: { id: 'aup_1' } }]);
		const stateDir = mkdtempSync(path.join(tmpdir(), 'tramline-agent-'));
		const agent = new Agent({
			runtime,
			client,
			stateDir,
			version: 'test',
			log: () => {},
			selfUpdate: new SelfUpdater(runtime, { stateDir, image, log: () => {} })
		});
		await agent.hello();
		await agent.sync();
		await vi.waitFor(() => expect(runtime.containers.has(HELPER_NAME)).toBe(true));
		await agent.tick();
		expect(calls.reports.at(-1)!.agentUpdate).toMatchObject({ id: 'aup_1', state: 'running' });
	});
});

describe('Agent metrics', () => {
	it('sends samples of the node and its workloads, once it has a baseline', async () => {
		const runtime = new FakeRuntime();
		const { client } = fakeClient([desiredState()]);
		const metrics = vi.fn(async () => {});
		const proc = mkdtempSync(path.join(tmpdir(), 'tramline-proc-'));
		const stat = (busy: number, idle: number) =>
			writeFileSync(path.join(proc, 'stat'), `cpu  ${busy} 0 0 ${idle} 0 0 0 0\n`);
		writeFileSync(path.join(proc, 'meminfo'), 'MemTotal: 8192000 kB\nMemAvailable: 4096000 kB\n');
		stat(100, 900);
		const agent = new Agent({
			runtime,
			client: { ...client, metrics },
			stateDir: mkdtempSync(path.join(tmpdir(), 'tramline-agent-')),
			version: 'test',
			procDir: proc,
			log: () => {}
		});
		await agent.hello();
		await agent.sync();
		runtime.containerStats.set('tl-dep_1-0', {
			cpuNs: 0,
			memoryBytes: 64 * 1024 * 1024,
			memoryLimitBytes: 0,
			rxBytes: 0,
			txBytes: 0
		});
		// the first round only sets baselines, so there's nothing to send
		await agent.sendMetrics();
		expect(metrics).not.toHaveBeenCalled();

		// a rate needs time to pass between samples
		await new Promise((resolve) => setTimeout(resolve, 5));
		stat(200, 1800);
		runtime.containerStats.set('tl-dep_1-0', {
			cpuNs: 1e6,
			memoryBytes: 64 * 1024 * 1024,
			memoryLimitBytes: 0,
			rxBytes: 10,
			txBytes: 5
		});
		await agent.sendMetrics();
		expect(metrics).toHaveBeenCalledWith(
			expect.objectContaining({
				node: expect.objectContaining({ cpuPercent: 10, memoryUsedMb: 4000, memoryTotalMb: 8000 }),
				containers: [
					expect.objectContaining({ deploymentId: 'dep_1', memoryMb: 64, rxBytes: 10, txBytes: 5 })
				]
			})
		);
	});
});

describe('Agent builds', () => {
	const build = (deploymentId: string) => ({
		deploymentId,
		serviceId: 'svc_1',
		organizationId: 'org_1',
		repo: 'https://github.com/acme/api',
		ref: 'main',
		commit: null,
		token: null,
		rootDirectory: '/',
		builder: 'railpack' as const,
		dockerfilePath: null,
		buildCommand: null,
		startCommand: null,
		image: `tramline/svc_1:${deploymentId}`,
		secrets: {},
		scan: 'off' as const
	});

	function setup(desired: DesiredState[]) {
		const runtime = new FakeRuntime();
		const stateDir = stateDirWithTools();
		runtime.onExec = async (cmd, { onLine, stdout }) => {
			if (cmd[0] === 'sh') onLine('stdout', 'c'.repeat(40));
			if (cmd[0] === 'test') return 1;
			if (cmd[0] === 'buildctl' && cmd[1] === 'build') {
				const name = cmd.at(-1)!.replace('type=docker,name=', '');
				runtime.images.set(name, { id: `sha256:${name.split(':')[1]}`, created: Date.now() });
				stdout?.write(await imageArchive(name));
			}
			return 0;
		};
		const { client, calls } = fakeClient(desired);
		const agent = new Agent({
			runtime,
			client,
			stateDir,
			version: 'test',
			tools: fakeTools,
			log: () => {},
			healIntervalMs: 0
		});
		return { agent, runtime, calls };
	}

	it('builds what the control plane asks for and reports the result', async () => {
		const withBuild = { ...desiredState([]), revision: 'b1', builds: [build('dep_7')] };
		const { agent, calls } = setup([withBuild, { ...desiredState([]), revision: 'b2' }]);
		await agent.hello();
		await agent.sync();
		await vi.waitFor(() => expect(agent.builds.get('dep_7')?.state).toBe('succeeded'));
		await agent.tick();
		expect(calls.reports.at(-1)!.builds).toEqual([
			{
				deploymentId: 'dep_7',
				state: 'succeeded',
				image: 'sha256:dep_7',
				commit: 'c'.repeat(40),
				error: null,
				scan: null
			}
		]);

		// once the control plane moves on, the agent forgets it
		await agent.sync();
		await agent.tick();
		expect(calls.reports.at(-1)!.builds).toEqual([]);
	});

	it('pulls and scans registry images in the build queue', async () => {
		const withScan = {
			...desiredState([]),
			revision: 's1',
			scans: [{ deploymentId: 'dep_9', image: 'traefik/whoami', scan: 'warn' as const }]
		};
		const { agent, runtime } = setup([withScan]);
		runtime.digests.set('traefik/whoami', 'traefik/whoami@sha256:abc');
		await agent.hello();
		await agent.sync();
		await vi.waitFor(() => expect(agent.builds.get('dep_9')?.state).toBe('succeeded'));
		expect(agent.builds.get('dep_9')?.image).toBe('traefik/whoami@sha256:abc');
	});

	it('sends a volume to another node, keeping its service stopped until the move settles', async () => {
		const image = 'ghcr.io/jtcorrin/tramline-agent:test';
		const send = {
			...desiredState([]),
			revision: 't1',
			transfers: [
				{
					id: 'mov_1',
					role: 'send' as const,
					volume: 'tl-vol_1',
					port: 19_600,
					token: 'token',
					stop: ['tl-dep_1-0']
				}
			]
		};
		const runtime = new FakeRuntime();
		runtime.pulled.add(image);
		runtime.onExec = (cmd, options) => {
			options.onLine(
				'stdout',
				JSON.stringify(
					cmd.at(-1) === 'send' ? { done: true, bytes: 10, sha256: 'b'.repeat(64) } : { done: true }
				)
			);
			return 0;
		};
		const { client, calls } = fakeClient([send, send, { ...desiredState([]), revision: 't2' }]);
		const agent = new Agent({
			runtime,
			client,
			stateDir: mkdtempSync(path.join(tmpdir(), 'tramline-agent-')),
			version: 'test',
			mesh: { image, endpoint: null },
			log: () => {}
		});
		await agent.hello();
		await agent.sync();
		await agent.tick();
		await vi.waitFor(() => expect(agent.transfers.reports[0]?.state).toBe('succeeded'));
		expect(agent.converger.held.has('tl-dep_1-0')).toBe(true);
		await agent.sync();
		await agent.tick();
		expect(calls.reports.at(-1)!.transfers).toEqual([
			{
				id: 'mov_1',
				role: 'send',
				state: 'succeeded',
				bytes: 10,
				total: null,
				sha256: 'b'.repeat(64),
				error: null
			}
		]);
		expect(agent.converger.held.has('tl-dep_1-0')).toBe(true);

		// the control plane moved on: the containers are the converger's again
		await agent.sync();
		await agent.tick();
		expect(agent.converger.held.size).toBe(0);
		expect(calls.reports.at(-1)!.transfers).toBeUndefined();
	});

	it('runs backups and restores, holding containers during a volume restore', async () => {
		const key = Buffer.alloc(32, 7).toString('base64');
		const withJobs = {
			...desiredState([]),
			revision: 'j1',
			backups: [
				{
					id: 'bak_1',
					kind: 'volume' as const,
					container: null,
					volume: 'tl-vol_1',
					url: 'https://bucket.example/bak_1',
					key,
					via: null
				},
				// no presigned URL yet: fails rather than uploading anywhere
				{
					id: 'bak_2',
					kind: 'postgres' as const,
					container: 'tl-db-0',
					volume: 'v',
					url: null,
					key: null,
					via: null
				}
			],
			restores: [
				{
					id: 'rst_1',
					kind: 'volume' as const,
					container: null,
					stop: ['tl-dep_1-0'],
					volume: 'tl-vol_1',
					url: 'https://bucket.example/bak_0',
					key,
					via: null
				}
			]
		};
		const runtime = new FakeRuntime();
		const { client, calls } = fakeClient([withJobs, { ...desiredState([]), revision: 'j2' }]);
		const chunks: Buffer[] = [];
		await pipeline(Readable.from([gzipSync('tar')]), encrypt(key), async (source) => {
			for await (const chunk of source) chunks.push(chunk as Buffer);
		});
		const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
			init?.method === 'PUT'
				? new Response(null, { status: 200 })
				: new Response(new Uint8Array(Buffer.concat(chunks)))
		);
		const agent = new Agent({
			runtime,
			client,
			stateDir: stateDirWithTools(),
			version: 'test',
			fetcher,
			tools: fakeTools,
			log: () => {}
		});
		await agent.hello();
		await agent.sync();
		await agent.tick();
		await vi.waitFor(() => expect(agent.jobs.restore.get('rst_1')?.state).toBe('succeeded'));
		expect(agent.jobs.backup.get('bak_1')?.state).toBe('succeeded');
		expect(agent.jobs.backup.get('bak_2')).toMatchObject({
			state: 'failed',
			error: 'No upload URL for this backup'
		});
		expect(runtime.calls).toContain('stop tl-dep_1-0 30');
		// released afterwards, so the next pass starts it again
		expect(agent.converger.held.size).toBe(0);
		await agent.tick();
		expect(calls.reports.at(-1)!.backups.map((b) => b.id)).toEqual(['bak_1', 'bak_2']);
		expect(calls.reports.at(-1)!.restores.map((r) => r.state)).toEqual(['succeeded']);

		// once the control plane moves on, they are forgotten
		await agent.sync();
		await agent.tick();
		expect(calls.reports.at(-1)!.backups).toEqual([]);
	});

	it('skips builds cancelled while waiting their turn', async () => {
		const both = { ...desiredState([]), revision: 'b1', builds: [build('dep_1'), build('dep_2')] };
		const onlyFirst = { ...desiredState([]), revision: 'b2', builds: [build('dep_1')] };
		const { agent, runtime } = setup([both, onlyFirst]);
		await agent.hello();
		await agent.sync();
		await agent.sync(); // dep_2 removed before its turn
		await vi.waitFor(() => expect(agent.builds.get('dep_1')?.state).toBe('succeeded'));
		await vi.waitFor(() => expect(agent.builds.has('dep_2')).toBe(false));
		expect(runtime.images.has('tramline/svc_1:dep_2')).toBe(false);
	});

	it('never cancels a scan started meanwhile from a newer desired state', async () => {
		// a report step works from the desired state it began with; while it's busy (a full
		// converge can pull images for minutes), sync receives a newer one with a new scan
		const before = { ...desiredState([]), revision: 'r1' };
		const withScan = {
			...desiredState([]),
			revision: 'r2',
			scans: [{ deploymentId: 'dep_9', image: 'traefik/whoami', scan: 'warn' as const }]
		};
		const { agent, runtime } = setup([before, withScan]);
		runtime.digests.set('traefik/whoami', 'traefik/whoami@sha256:abc');
		let finishPull!: () => void;
		const pull = runtime.pull.bind(runtime);
		runtime.pull = async (image) => {
			// the scan's pull, which keeps it running
			if (image === 'traefik/whoami') await new Promise<void>((r) => (finishPull = r));
			return pull(image);
		};
		await agent.hello();
		await agent.sync();
		// from now on, a full converge on the old state takes a while
		let finishHeal!: () => void;
		const run = agent.converger.run.bind(agent.converger);
		agent.converger.run = async (desired) => {
			if (desired.revision === 'r1') await new Promise<void>((r) => (finishHeal = r));
			return run(desired);
		};
		const step = agent.tick();
		await vi.waitFor(() => expect(finishHeal).toBeTypeOf('function'));
		await agent.sync();
		await vi.waitFor(() => expect(finishPull).toBeTypeOf('function'));
		finishHeal();
		await step;
		expect(agent.builds.get('dep_9')).toMatchObject({ state: 'running', error: null });
		finishPull();
		await vi.waitFor(() => expect(agent.builds.get('dep_9')?.state).not.toBe('running'));
		expect(agent.builds.get('dep_9')).toMatchObject({ state: 'succeeded', error: null });
	});

	it('stops a running build the control plane no longer wants', async () => {
		const running = { ...desiredState([]), revision: 'b1', builds: [build('dep_9')] };
		const dropped = { ...desiredState([]), revision: 'b2' };
		const { agent, runtime } = setup([running, dropped]);
		let release!: () => void;
		const base = runtime.onExec!;
		runtime.onExec = (cmd, options) => {
			// a long build: it only finishes when the builder is removed
			if (cmd[0] === 'buildctl' && cmd[1] === 'build') {
				return new Promise<number>((resolve) => (release = () => resolve(137)));
			}
			return base(cmd, options);
		};
		const remove = runtime.remove.bind(runtime);
		runtime.remove = async (name) => {
			if (name === 'tl-build-dep_9') release?.();
			await remove(name);
		};
		await agent.hello();
		await agent.sync();
		await vi.waitFor(() => expect(release).toBeTypeOf('function'));
		await agent.sync(); // the control plane timed it out
		await vi.waitFor(() => expect(agent.builds.has('dep_9')).toBe(false));
		expect(runtime.containers.has('tl-build-dep_9')).toBe(false);
		expect(agent.queues.build.active).toEqual([]);
	});
});

describe('ControlPlane client', () => {
	it('authenticates, long-polls and maps errors', async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
			const u = String(url);
			if (u.endsWith('/hello')) return Response.json({ nodeId: 'node_1', name: 'local' });
			if (u.includes('/desired?revision=r1')) return new Response(null, { status: 204 });
			if (u.endsWith('/desired')) return Response.json(desiredState());
			if (u.endsWith('/report')) return new Response(null, { status: 204 });
			if (
				u.endsWith('/queries/q%2F1') ||
				u.endsWith('/bucket-requests/b%2F1') ||
				u.endsWith('/access')
			) {
				return new Response(null, { status: 204 });
			}
			// a proxy in the way answers with something that isn't Tramline's JSON
			if (u.endsWith('/logs')) return new Response('<html>Bad gateway</html>', { status: 502 });
			return Response.json(
				{ error: { code: 'unauthenticated', message: 'Unknown agent token' } },
				{ status: 401 }
			);
		});
		const cp = new ControlPlane('http://cp.test/', 'tok', fetch);

		expect(await cp.hello({} as AgentHello)).toEqual({ nodeId: 'node_1', name: 'local' });
		expect(await cp.desired(null)).toMatchObject({ revision: desiredState().revision });
		expect(await cp.desired('r1')).toBeNull();
		await cp.report({ containers: [], revision: null });
		await expect(
			cp.metrics({ at: new Date(0).toISOString(), node: null, containers: [] })
		).rejects.toMatchObject({ status: 401 });
		await expect(cp.logs([])).rejects.toMatchObject({ status: 502, message: 'HTTP 502' });
		await cp.answer('q/1', { columns: [], rows: [], truncated: false } as never);
		await cp.access([]);
		await cp.answerBucket('b/1', { ok: false, error: 'unreachable' });
		expect(fetch.mock.calls.map(([u]) => String(u))).toEqual(
			expect.arrayContaining([
				'http://cp.test/api/agent/v1/queries/q%2F1',
				'http://cp.test/api/agent/v1/bucket-requests/b%2F1',
				'http://cp.test/api/agent/v1/access'
			])
		);

		const [url, init] = fetch.mock.calls[0]!;
		expect(url).toBe('http://cp.test/api/agent/v1/hello');
		expect(init?.headers).toMatchObject({
			authorization: 'Bearer tok',
			'content-type': 'application/json'
		});
	});
});
