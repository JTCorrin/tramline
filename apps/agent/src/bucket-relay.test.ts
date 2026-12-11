import type { BucketRelayResult, DesiredBucketRequest } from '@tramline/contracts';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	AGENT_ENTRY,
	BucketRelay,
	RELAY_IDLE_MS,
	relayName,
	relayRequest,
	runRelayRequest,
	runRelayTransfer,
	type RelaySpec
} from './bucket-relay';
import { LABELS } from './runtime';
import { desiredContainer, desiredState, FakeRuntime } from './testing';

const garage = desiredContainer({
	name: 'tl-dep_g-0',
	deploymentId: 'dep_g',
	network: 'tl-env_1',
	bucket: { name: 'tl-files', keys: [] }
});
const other = desiredContainer({ name: 'tl-dep_a-0', deploymentId: 'dep_a', network: 'tl-env_1' });

const request = (overrides: Partial<DesiredBucketRequest> = {}): DesiredBucketRequest => ({
	id: 'brq_00000001',
	container: garage.name,
	network: garage.network,
	method: 'GET',
	path: '/tl-files?list-type=2',
	port: 3900,
	headers: { host: 'tl-dep_g-0:3900', authorization: 'AWS4-HMAC-SHA256 …' },
	body: null,
	...overrides
});

describe('one relayed request', () => {
	let server: Server;
	let seen: { method?: string; url?: string; host?: string; body: string }[];
	let port: number;

	beforeEach(async () => {
		seen = [];
		server = createServer(async (req: IncomingMessage, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			seen.push({
				method: req.method,
				url: req.url,
				host: req.headers.host,
				body: Buffer.concat(chunks).toString()
			});
			if (req.url === '/denied') {
				res.writeHead(403);
				res.end('<Error><Code>AccessDenied</Code></Error>');
				return;
			}
			if (req.url === '/big') {
				res.end(Buffer.alloc(64));
				return;
			}
			res.writeHead(200, { 'content-type': 'application/xml', etag: '"x"' });
			res.end('<ok/>');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		port = (server.address() as AddressInfo).port;
	});
	afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

	const spec = (overrides: Partial<RelaySpec> = {}): RelaySpec => ({
		host: '127.0.0.1',
		port,
		method: 'PUT',
		path: '/tl-files/a%20b.txt',
		headers: { host: 'tl-dep_g-0:3900', 'x-amz-date': '20261210T000000Z' },
		bodyFile: null,
		...overrides
	});

	it('goes to the address with the signed host, and comes back whole', async () => {
		const result = await relayRequest(spec(), Buffer.from('hello'));
		expect(seen).toEqual([
			{ method: 'PUT', url: '/tl-files/a%20b.txt', host: 'tl-dep_g-0:3900', body: 'hello' }
		]);
		expect(result).toMatchObject({ ok: true, status: 200, headers: { etag: '"x"' } });
		expect(Buffer.from((result as { body: string }).body, 'base64').toString()).toBe('<ok/>');
	});

	it('refuses a response bigger than it carries', async () => {
		expect(await relayRequest(spec({ method: 'GET', path: '/big' }), null, 32)).toMatchObject({
			ok: false,
			error: expect.stringContaining('use an S3 client')
		});
	});

	it('gives up on a Garage that never answers', async () => {
		const quiet = createServer(() => {
			// never answers
		});
		await new Promise<void>((resolve) => quiet.listen(0, '127.0.0.1', resolve));
		try {
			const result = await relayRequest(
				spec({ method: 'GET', port: (quiet.address() as AddressInfo).port }),
				null,
				undefined,
				50
			);
			expect(result).toEqual({ ok: false, error: 'Garage did not answer in time' });
		} finally {
			quiet.closeAllConnections();
			await new Promise<void>((resolve) => quiet.close(() => resolve()));
		}
	});

	it("says when it can't reach Garage", async () => {
		const closed = await relayRequest(spec({ port: 1 }), null);
		expect(closed).toMatchObject({
			ok: false,
			error: expect.stringContaining("Couldn't reach Garage")
		});
	});

	it('streams a backup up from a file, or down to stdout, and says why it failed', async () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'relay-'));
		const bodyFile = path.join(dir, 'bak_1.enc');
		writeFileSync(bodyFile, 'encrypted backup');
		const collect = () => {
			const stream = new PassThrough();
			let text = '';
			stream.on('data', (chunk: Buffer) => (text += chunk.toString()));
			return { stream, text: () => text };
		};
		const out = collect();
		const err = collect();
		const env = (s: Partial<RelaySpec>) => ({ TRAMLINE_RELAY: JSON.stringify(spec(s)) });

		expect(await runRelayTransfer(env({ bodyFile }), out.stream, err.stream, dir)).toBe(0);
		expect(seen.at(-1)).toMatchObject({ method: 'PUT', body: 'encrypted backup' });
		expect(existsSync(bodyFile)).toBe(false);

		expect(await runRelayTransfer(env({ method: 'GET', path: '/x' }), out.stream, err.stream)).toBe(
			0
		);
		expect(out.text()).toBe('<ok/>');

		expect(
			await runRelayTransfer(env({ method: 'GET', path: '/denied' }), out.stream, err.stream)
		).toBe(1);
		expect(err.text()).toBe('HTTP 403 AccessDenied\n');
		expect(await runRelayTransfer(env({ method: 'GET', port: 1 }), out.stream, err.stream)).toBe(1);
		expect(err.text()).toContain("Couldn't reach the bucket");
	});

	it('runs from the relay container: reads the body file once, prints JSON', async () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'relay-'));
		const bodyFile = path.join(dir, 'tramline-relay-brq_00000001');
		writeFileSync(bodyFile, 'from a file');
		const out = new PassThrough();
		let printed = '';
		out.on('data', (chunk: Buffer) => (printed += chunk.toString()));
		await runRelayRequest({ TRAMLINE_RELAY: JSON.stringify(spec({ bodyFile })) }, out, dir);
		expect(seen[0]!.body).toBe('from a file');
		expect(existsSync(bodyFile)).toBe(false);
		expect(JSON.parse(printed)).toMatchObject({ ok: true, status: 200 });

		printed = '';
		await runRelayRequest({}, out, dir);
		expect(JSON.parse(printed)).toMatchObject({ ok: false });
	});

	it('reads no file but the body file the agent put there', async () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'relay-'));
		const other = path.join(dir, 'secret');
		writeFileSync(other, 'not for Garage');
		const out = new PassThrough();
		let printed = '';
		out.on('data', (chunk: Buffer) => (printed += chunk.toString()));
		await runRelayRequest({ TRAMLINE_RELAY: JSON.stringify(spec({ bodyFile: other })) }, out);
		expect(JSON.parse(printed)).toMatchObject({
			ok: false,
			error: expect.stringContaining('body file')
		});
		expect(seen).toEqual([]);
		expect(existsSync(other)).toBe(true);
	});
});

describe('the relay container', () => {
	let runtime: FakeRuntime;
	let now: number;
	let relay: BucketRelay;
	const desired = () => ({ ...desiredState([garage, other]), bucketRequests: [request()] });

	beforeEach(async () => {
		runtime = new FakeRuntime();
		await runtime.run({
			name: garage.name,
			image: 'garage',
			env: {},
			labels: {},
			network: garage.network,
			aliases: [],
			restart: { name: 'no', maxRetries: 0 },
			security: { capabilities: [], pidsLimit: 1, memoryMb: null, readOnlyRootFilesystem: true }
		});
		now = 1_000_000;
		relay = new BucketRelay(runtime, {
			image: 'tramline-agent:test',
			nodeId: () => 'node_1',
			now: () => now
		});
		runtime.onExec = (_cmd, options) => {
			const result: BucketRelayResult = { ok: true, status: 200, headers: {}, body: '' };
			options.stdout!.write(JSON.stringify(result));
			return 0;
		};
	});

	it("is started once, from the agent's image, on the bucket's network, and sends each request once", async () => {
		const answers: [string, BucketRelayResult][] = [];
		const answer = async (id: string, result: BucketRelayResult) => {
			answers.push([id, result]);
		};
		await relay.sync(desired(), answer);
		await relay.sync(desired(), answer);
		expect(answers).toEqual([['brq_00000001', { ok: true, status: 200, headers: {}, body: '' }]]);
		const container = runtime.containers.get(relayName('node_1'))!;
		expect(container.spec).toMatchObject({
			image: 'tramline-agent:test',
			cmd: ['relay'],
			network: 'tl-env_1',
			security: { capabilities: [] },
			labels: { [LABELS.role]: 'relay', [LABELS.node]: 'node_1' }
		});
		expect(container.spec.volumes ?? []).toEqual([]);
		expect(container.spec.ports ?? []).toEqual([]);
		const [exec] = runtime.execs;
		expect(exec!.cmd).toEqual(['node', AGENT_ENTRY, 'relay-request']);
		const spec = JSON.parse(exec!.env!.TRAMLINE_RELAY!) as RelaySpec;
		// Garage's own address on its network, never a name the control plane chose
		expect(spec).toMatchObject({ host: '172.30.0.2', port: 3900, bodyFile: null });
	});

	it('joins another environment network when a bucket there needs it, and puts a body in a file', async () => {
		await relay.send(desired(), request());
		const elsewhere = desiredContainer({
			name: 'tl-dep_h-0',
			deploymentId: 'dep_h',
			network: 'tl-env_2',
			bucket: { name: 'tl-other', keys: [] }
		});
		await runtime.run({
			...runtime.containers.get(garage.name)!.spec,
			name: elsewhere.name,
			network: 'tl-env_2'
		});
		await relay.send(
			{ ...desiredState([garage, elsewhere]) },
			request({
				id: 'brq_00000002',
				container: elsewhere.name,
				network: 'tl-env_2',
				method: 'PUT',
				body: Buffer.from('hi').toString('base64')
			})
		);
		expect(runtime.calls).toContain(`connect ${relayName('node_1')} tl-env_2`);
		expect(
			runtime.files.get(`${relayName('node_1')}:/tmp/tramline-relay-brq_00000002`)!.toString()
		).toBe('hi');
	});

	it("only reaches a Garage container this node runs, on that container's network", async () => {
		expect(await relay.send(desired(), request({ container: other.name }))).toMatchObject({
			ok: false,
			error: `${other.name} isn't a bucket this node runs`
		});
		expect(await relay.send(desired(), request({ network: 'tl-env_9' }))).toMatchObject({
			ok: false
		});
		expect(runtime.execs).toEqual([]);
	});

	it('answers with the error when sending throws', async () => {
		runtime.onExec = () => {
			throw new Error('exec broke');
		};
		const answers: [string, BucketRelayResult][] = [];
		await relay.sync(desired(), async (id, result) => {
			answers.push([id, result]);
		});
		expect(answers).toEqual([
			['brq_00000001', { ok: false, error: expect.stringContaining('exec broke') }]
		]);
	});

	it('reports a relay that failed', async () => {
		runtime.onExec = (_cmd, options) => {
			options.onLine('stderr', 'node: not found');
			return 127;
		};
		expect(await relay.send(desired(), request())).toEqual({ ok: false, error: 'node: not found' });
	});

	describe('moving a backup', () => {
		const link = 'tl-link-env_2-svc_b';
		const via = { network: 'tl-env_2', container: link, port: 3900 };
		const url =
			'http://files.production.tramline.internal:3900/tl-files/backups/bak_1?X-Amz-Signature=abc';
		const withLink = () => ({
			...desiredState([garage]),
			mesh: {
				address: '10.90.0.1',
				cidr: '10.90.0.0/16',
				listenPort: 51820,
				relay: false,
				peers: [],
				forwards: [],
				links: [
					{
						name: link,
						network: 'tl-env_2',
						alias: 'files.production.tramline.internal',
						port: 3900,
						meshPort: 20001
					}
				]
			}
		});

		beforeEach(async () => {
			await runtime.run({
				...runtime.containers.get(garage.name)!.spec,
				name: link,
				network: 'tl-env_2'
			});
		});

		it('sends the file up from the relay, to the link on that network, signed for the private name', async () => {
			const dir = mkdtempSync(path.join(tmpdir(), 'relay-'));
			const file = path.join(dir, 'bak_1.enc');
			writeFileSync(file, 'sealed');
			// whatever the bucket answers an upload with is dropped
			runtime.onExec = (_cmd, options) => {
				options.stdout!.write('<ok/>');
				return 0;
			};
			await relay.transfer(withLink(), via, { method: 'PUT', url, file });
			expect(runtime.archives.has(`${relayName('node_1')}:/tmp`)).toBe(true);
			const [exec] = runtime.execs;
			expect(exec!.cmd).toEqual(['node', AGENT_ENTRY, 'relay-transfer']);
			expect(JSON.parse(exec!.env!.TRAMLINE_RELAY!)).toEqual({
				host: '172.30.0.2',
				port: 3900,
				method: 'PUT',
				path: '/tl-files/backups/bak_1?X-Amz-Signature=abc',
				headers: {
					host: 'files.production.tramline.internal:3900',
					'content-type': 'application/octet-stream'
				},
				bodyFile: '/tmp/bak_1.enc'
			});
		});

		it('writes a download to the file, and fails with what the bucket said', async () => {
			const file = path.join(mkdtempSync(path.join(tmpdir(), 'relay-')), 'rst_1.enc');
			runtime.onExec = (_cmd, options) => {
				options.stdout!.write('sealed');
				return 0;
			};
			await relay.transfer(withLink(), via, { method: 'GET', url, file });
			expect(readFileSync(file, 'utf8')).toBe('sealed');

			runtime.onExec = (_cmd, options) => {
				options.onLine('stderr', 'HTTP 403 AccessDenied');
				return 1;
			};
			await expect(relay.transfer(withLink(), via, { method: 'GET', url, file })).rejects.toThrow(
				'Download failed: HTTP 403 AccessDenied'
			);
		});

		it("only reaches a Garage or link this node runs, and isn't swept mid-transfer", async () => {
			await expect(
				relay.transfer(desiredState([garage]), via, { method: 'GET', url, file: '/dev/null' })
			).rejects.toThrow(`${link} isn't a bucket this node can reach`);
			let finish = () => {};
			runtime.onExec = () => new Promise<number>((resolve) => (finish = () => resolve(0)));
			const moving = relay.transfer(withLink(), via, {
				method: 'GET',
				url,
				file: path.join(mkdtempSync(path.join(tmpdir(), 'relay-')), 'f')
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			now += RELAY_IDLE_MS * 2;
			await relay.sweep(await runtime.list());
			expect(runtime.containers.has(relayName('node_1'))).toBe(true);
			finish();
			await moving;
		});
	});

	it('is removed once idle', async () => {
		await relay.send(desired(), request());
		await relay.sweep(await runtime.list());
		expect(runtime.containers.has(relayName('node_1'))).toBe(true);
		now += RELAY_IDLE_MS;
		await relay.sweep(await runtime.list());
		expect(runtime.containers.has(relayName('node_1'))).toBe(false);
	});
});
