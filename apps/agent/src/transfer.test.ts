import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { archiveSize, probe, receive, send, type TransferIo } from './transfer';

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
			...io
		}
	);
	done.catch(() => {});
	return { port, done, events };
}

const quiet: TransferIo = { emit: () => {}, retryMs: 20, reachMs: 2_000 };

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
			spawnTar: () => spawn('sh', ['-c', 'cat > /dev/null; echo broken >&2; exit 2'], {
				stdio: ['pipe', 'pipe', 'pipe']
			})
		});
		const port = await receiver.port;
		await expect(send({ dir: from, host: '127.0.0.1', port, token: 't' }, quiet)).rejects.toThrow(
			/tar exited with 2/
		);
		await expect(receiver.done).rejects.toThrow(/broken/);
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
});
