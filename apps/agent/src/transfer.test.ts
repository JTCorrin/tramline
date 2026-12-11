import { spawn } from 'node:child_process';
import net from 'node:net';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	archiveSize,
	frame,
	probe,
	readLine,
	receive,
	runTransfer,
	send,
	Unframer,
	type TransferIo
} from './transfer';

let root: string;
beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), 'tl-transfer-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const dirs = () => {
	const from = path.join(root, 'from');
	const to = path.join(root, 'to');
	mkdirSync(path.join(from, 'pgdata', 'base'), { recursive: true });
	mkdirSync(to);
	writeFileSync(path.join(from, 'pgdata', 'base', 'table'), Buffer.alloc(200_000, 7));
	writeFileSync(path.join(from, 'PG_VERSION'), '17\n');
	symlinkSync('PG_VERSION', path.join(from, 'version-link'));
	// what was in the target volume before goes
	writeFileSync(path.join(to, 'stale'), 'old');
	return { from, to };
};

/** Starts a receiver on a free port and resolves with the port once it listens. */
function listen(to: string, token: string, io: Partial<TransferIo> = {}) {
	const events: Record<string, unknown>[] = [];
	let ready: (port: number) => void;
	const port = new Promise<number>((resolve) => (ready = resolve));
	const done = receive(
		{ dir: to, token, port: 0, host: '127.0.0.1' },
		{
			emit: (event) => {
				events.push(event);
				if (event.state === 'listening') ready(event.port as number);
			},
			progressMs: 1,
			...io
		}
	);
	done.catch(() => {});
	return { port, done, events };
}

const quiet: TransferIo = { emit: () => {}, retryMs: 20, reachMs: 2_000, progressMs: 1 };

describe('volume transfers', () => {
	it('copies a directory across, checked at both ends', async () => {
		const { from, to } = dirs();
		const receiver = listen(to, 'secret-token');
		const port = await receiver.port;

		await probe({ host: '127.0.0.1', port, token: 'secret-token' }, quiet);
		const sent = await send({ dir: from, host: '127.0.0.1', port, token: 'secret-token' }, quiet);
		const received = await receiver.done;

		expect(received).toEqual(sent);
		expect(sent.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(readFileSync(path.join(to, 'pgdata', 'base', 'table'))).toEqual(
			Buffer.alloc(200_000, 7)
		);
		expect(readFileSync(path.join(to, 'PG_VERSION'), 'utf8')).toBe('17\n');
		expect(readlinkSync(path.join(to, 'version-link'))).toBe('PG_VERSION');
		expect(() => readFileSync(path.join(to, 'stale'))).toThrow();
	});

	it('crosses forwards that close both directions together, as the mesh does', async () => {
		const { from, to } = dirs();
		const receiver = listen(to, 't');
		const port = await receiver.port;
		// like the mesh daemon's forwards: piped both ways, torn down when either side closes
		const proxy = net.createServer((client) => {
			const upstream = net.connect(port, '127.0.0.1');
			client.pipe(upstream).pipe(client);
			const close = () => {
				client.destroy();
				upstream.destroy();
			};
			for (const s of [client, upstream]) {
				s.on('close', close);
				s.on('error', close);
			}
		});
		await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
		const via = (proxy.address() as net.AddressInfo).port;
		try {
			const sent = await send({ dir: from, host: '127.0.0.1', port: via, token: 't' }, quiet);
			expect(await receiver.done).toEqual(sent);
		} finally {
			proxy.close();
		}
	});

	it('frames a stream and reads it back, ending on the empty frame', () => {
		const got: string[] = [];
		const unframer = new Unframer((payload) => got.push(payload.toString()));
		const wire = Buffer.concat([
			frame(Buffer.from('ab')),
			frame(Buffer.from('cde')),
			frame(Buffer.alloc(0))
		]);
		expect(unframer.push(wire.subarray(0, 5))).toBe(false);
		expect(unframer.push(wire.subarray(5))).toBe(true);
		expect(got).toEqual(['ab', 'cde']);
		expect(() => new Unframer(() => {}).push(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toThrow(
			/too big/
		);
	});

	it('refuses a sender without the token, and keeps listening for the right one', async () => {
		const { from, to } = dirs();
		const receiver = listen(to, 'right');
		const port = await receiver.port;

		await expect(
			send({ dir: from, host: '127.0.0.1', port, token: 'wrong' }, quiet)
		).rejects.toThrow();
		const sent = await send({ dir: from, host: '127.0.0.1', port, token: 'right' }, quiet);
		expect(await receiver.done).toEqual(sent);
	});

	it('says no when the receiving node lacks the room', async () => {
		const { from, to } = dirs();
		const receiver = listen(to, 't', { freeBytes: async () => 1_000 });
		const port = await receiver.port;
		await expect(send({ dir: from, host: '127.0.0.1', port, token: 't' }, quiet)).rejects.toThrow(
			/MB free, and the data needs/
		);
	});

	it('fails the sender when unpacking fails on the other side', async () => {
		const { from, to } = dirs();
		const receiver = listen(to, 't', {
			spawnTar: () =>
				spawn('sh', ['-c', 'cat > /dev/null; echo broken >&2; exit 2'], {
					stdio: ['pipe', 'pipe', 'pipe']
				})
		});
		const port = await receiver.port;
		await expect(send({ dir: from, host: '127.0.0.1', port, token: 't' }, quiet)).rejects.toThrow(
			/tar exited with 2/
		);
		await expect(receiver.done).rejects.toThrow(/broken/);
	});

	it('says why archiving failed on the sending side', async () => {
		const { from, to } = dirs();
		const receiver = listen(to, 't');
		const port = await receiver.port;
		const failing: TransferIo = {
			...quiet,
			spawnTar: () =>
				spawn('sh', ['-c', 'echo "cannot read pgdata" >&2; exit 2'], {
					stdio: ['pipe', 'pipe', 'pipe']
				})
		};
		await expect(send({ dir: from, host: '127.0.0.1', port, token: 't' }, failing)).rejects.toThrow(
			/Archiving failed \(tar exited with 2\): cannot read pgdata/
		);
	});

	it('gives up reaching a receiver that never comes', async () => {
		await expect(
			probe({ host: '127.0.0.1', port: 9, token: 't' }, { ...quiet, reachMs: 100 })
		).rejects.toThrow(/Couldn't reach the other node/);
	});

	it('estimates an archive from its files', async () => {
		const { from } = dirs();
		const size = await archiveSize(from);
		expect(size).toBeGreaterThan(200_000);
		expect(size).toBeLessThan(210_000);
	});

	it('says why, as its last line, when the helper is run wrongly', async () => {
		const lines: string[] = [];
		const write = vi
			.spyOn(process.stdout, 'write')
			.mockImplementation((chunk) => (lines.push(String(chunk)), true));
		try {
			vi.stubEnv('TRAMLINE_TRANSFER', '');
			expect(await runTransfer('receive')).toBe(1);
			vi.stubEnv('TRAMLINE_TRANSFER', JSON.stringify({ token: 't' }));
			expect(await runTransfer('send')).toBe(1);
			expect(await runTransfer('copy')).toBe(1);
		} finally {
			write.mockRestore();
			vi.unstubAllEnvs();
		}
		expect(lines.map((l) => JSON.parse(l))).toEqual([
			{ error: 'No transfer token' },
			{ error: 'No receiver to send to' },
			{ error: 'Unknown transfer role copy' }
		]);
	});
});

describe('readLine', () => {
	/** A server that answers each connection with `answer`, and the client's socket to it. */
	async function connect(answer: (socket: net.Socket) => void) {
		const server = net.createServer(answer);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as net.AddressInfo;
		const socket = net.connect(port, '127.0.0.1');
		await new Promise((resolve) => socket.once('connect', resolve));
		return { socket, close: () => server.close() };
	}

	it('reads one line', async () => {
		const { socket, close } = await connect((s) => s.write('ready\nmore'));
		await expect(readLine(socket, 1_000)).resolves.toBe('ready');
		socket.destroy();
		close();
	});

	it('gives up on a node that says nothing', async () => {
		const { socket, close } = await connect(() => {});
		await expect(readLine(socket, 50)).rejects.toThrow('No answer in time');
		socket.destroy();
		close();
	});

	it('fails when the other end hangs up first', async () => {
		const { socket, close } = await connect((s) => s.end());
		await expect(readLine(socket, 1_000)).rejects.toThrow('The connection closed');
		socket.destroy();
		close();
	});
});
