import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { lstat, readdir, rm, statfs } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Copies a volume from one node to another, straight over the mesh. It runs
 * inside a helper container on each node (`agent.mjs transfer …`), with the
 * volume at /data, and talks one line-based exchange before the data:
 *
 *   sender ─▶ `TLMOVE1 <probe|data> <token> <bytes or ->`
 *   receiver ─▶ `ready` | `error <why>`
 *   sender ─▶ the volume as a tar archive in frames (data only): a 4-byte
 *             length, then that many bytes; an empty frame ends it
 *   receiver ─▶ `ok <bytes> <sha256>` | `error <why>`
 *
 * Frames rather than closing the connection's sending half, since the mesh
 * forwards in between close both directions together.
 *
 * A probe lets the sending agent know the receiver is there before it stops
 * the service; the receiver keeps listening after one. The mesh encrypts
 * everything between nodes; the token keeps any other node from writing
 * into the volume. Both ends hash the archive, and the control plane only
 * switches the service over when the two hashes agree.
 */

export const TRANSFER_PORT = 7700;
const MAGIC = 'TLMOVE1';
const MAX_LINE = 512;
/** A copy that moves no bytes for this long has stalled. */
export const STALL_MS = 5 * 60_000;
/** How long the sender keeps trying to reach the receiver (both nodes' mesh forwards must be up). */
export const REACH_MS = 10 * 60_000;
const PROGRESS_MS = 2_000;
/** Room the receiver keeps free beyond the archive's size. */
const SPARE_BYTES = 64 * 1024 * 1024;

export interface TransferIo {
	/** Progress and the outcome, one JSON object per line. */
	emit: (event: Record<string, unknown>) => void;
	spawnTar?: (args: string[]) => ChildProcessByStdio<Writable | null, Readable | null, Readable>;
	freeBytes?: (dir: string) => Promise<number>;
	reachMs?: number;
	retryMs?: number;
	stallMs?: number;
	/** How often progress is reported; tests make it short. */
	progressMs?: number;
}

const defaultTar = (args: string[]) =>
	spawn('tar', args, { stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessByStdio<
		Writable,
		Readable,
		Readable
	>;

const defaultFree = async (dir: string) => {
	const s = await statfs(dir);
	return s.bavail * s.bsize;
};

const sameToken = (a: string, b: string) => {
	const x = createHash('sha256').update(a).digest();
	const y = createHash('sha256').update(b).digest();
	return timingSafeEqual(x, y);
};

/** Reads one `\n`-terminated line, leaving what follows it unread. */
export function readLine(socket: net.Socket, timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		let buffered = Buffer.alloc(0);
		const timer = setTimeout(() => finish(new Error('No answer in time')), timeoutMs);
		const finish = (error: Error | null, line?: string) => {
			clearTimeout(timer);
			socket.off('data', onData);
			socket.off('end', onEnd);
			socket.off('close', onEnd);
			socket.off('error', onError);
			if (error) reject(error);
			else resolve(line!);
		};
		const onData = (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			const at = buffered.indexOf(0x0a);
			if (at === -1) {
				if (buffered.length > MAX_LINE) finish(new Error('The line is too long'));
				return;
			}
			socket.pause();
			const rest = buffered.subarray(at + 1);
			if (rest.length) socket.unshift(rest);
			finish(null, buffered.subarray(0, at).toString('utf8').trim());
		};
		const onEnd = () => finish(new Error('The connection closed'));
		const onError = (error: Error) => finish(error);
		socket.on('data', onData);
		socket.once('end', onEnd);
		socket.once('close', onEnd);
		socket.once('error', onError);
		socket.resume();
	});
}

/** Counts and hashes what passes, and notices when nothing has for too long. */
class Meter {
	readonly hash = createHash('sha256');
	bytes = 0;
	last = Date.now();
	add(chunk: Buffer) {
		this.hash.update(chunk);
		this.bytes += chunk.length;
		this.last = Date.now();
	}
}

/** The largest frame a receiver takes: the sender's are what tar writes at once, far smaller. */
const MAX_FRAME = 4 * 1024 * 1024;

/** A frame: the payload's length (4 bytes, big-endian), then the payload. Empty ends the archive. */
export function frame(payload: Buffer) {
	const head = Buffer.alloc(4);
	head.writeUInt32BE(payload.length);
	return Buffer.concat([head, payload]);
}

/** Splits a stream of frames back into payloads; `push` says when the empty, last one came. */
export class Unframer {
	#buffer: Buffer = Buffer.alloc(0);
	#ended = false;
	constructor(private onPayload: (payload: Buffer) => void) {}

	push(chunk: Buffer): boolean {
		if (this.#ended) throw new Error('Data after the end of the archive');
		this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
		while (this.#buffer.length >= 4) {
			const length = this.#buffer.readUInt32BE(0);
			if (length > MAX_FRAME) throw new Error('A frame is too big');
			if (length === 0) {
				this.#ended = true;
				if (this.#buffer.length > 4) throw new Error('Data after the end of the archive');
				return true;
			}
			if (this.#buffer.length < 4 + length) break;
			this.onPayload(this.#buffer.subarray(4, 4 + length));
			this.#buffer = this.#buffer.subarray(4 + length);
		}
		return false;
	}
}

/** Empties a directory without removing it (it's the volume's mount point). */
async function empty(dir: string) {
	for (const entry of await readdir(dir)) {
		await rm(path.join(dir, entry), { recursive: true, force: true });
	}
}

/** Bytes a tar archive of `dir` takes, near enough: contents plus a header per entry, rounded to blocks. */
export async function archiveSize(dir: string): Promise<number> {
	let total = 1024;
	const walk = async (at: string) => {
		for (const entry of await readdir(at, { withFileTypes: true })) {
			const full = path.join(at, entry.name);
			const info = await lstat(full);
			total += 512;
			if (info.isFile()) total += Math.ceil(info.size / 512) * 512;
			else if (info.isDirectory()) await walk(full);
		}
	};
	await walk(dir);
	return total;
}

/**
 * Listens for the sender, takes one archive into `dir` (emptied first), and
 * resolves with what arrived. Probes are answered and listening goes on.
 */
export async function receive(
	options: { dir: string; token: string; port?: number; host?: string },
	io: TransferIo
): Promise<{ bytes: number; sha256: string }> {
	const tar = io.spawnTar ?? defaultTar;
	const free = io.freeBytes ?? defaultFree;
	const stallMs = io.stallMs ?? STALL_MS;
	await empty(options.dir);

	return new Promise((resolve, reject) => {
		let taken = false;
		let failures = 0;
		const server = net.createServer((socket) => {
			if (taken) return socket.destroy();
			void handle(socket).catch((error: Error) => {
				socket.destroy();
				if (taken) {
					server.close();
					reject(error);
				} else if (++failures > 20) {
					server.close();
					reject(new Error(`Too many bad connections; the last: ${error.message}`));
				}
			});
		});
		const handle = async (socket: net.Socket) => {
			const header = (await readLine(socket, 30_000)).split(' ');
			if (header.length !== 4 || header[0] !== MAGIC) throw new Error('Not a transfer');
			const [, mode, token, size] = header as [string, string, string, string];
			if (!sameToken(token, options.token)) throw new Error('Wrong token');
			if (mode === 'probe') {
				socket.end('ready\n');
				return;
			}
			if (mode !== 'data') throw new Error(`Unknown mode ${mode}`);
			const expected = size === '-' ? null : Number(size);
			if (expected !== null) {
				const room = await free(options.dir);
				if (room < expected + SPARE_BYTES) {
					socket.end(
						`error this node has ${Math.floor(room / 1e6)} MB free, and the data needs ${Math.ceil(expected / 1e6)} MB\n`
					);
					throw new Error('Not enough disk');
				}
			}
			taken = true;
			server.close();
			socket.write('ready\n');
			io.emit({ state: 'receiving', total: expected });

			const child = tar(['-x', '--numeric-owner', '-p', '-f', '-', '-C', options.dir]);
			const errors: string[] = [];
			child.stderr.on('data', (chunk: Buffer) => errors.push(chunk.toString('utf8')));
			const meter = new Meter();
			const ticker = setInterval(() => {
				io.emit({ bytes: meter.bytes, total: expected });
				if (Date.now() - meter.last > stallMs) {
					socket.destroy(new Error(`Nothing arrived for ${Math.round(stallMs / 60_000)} minutes`));
				}
			}, io.progressMs ?? PROGRESS_MS);
			try {
				const exited = new Promise<number>((done) => child.on('close', (code) => done(code ?? 1)));
				await new Promise<void>((done, fail) => {
					const frames = new Unframer((payload) => {
						meter.add(payload);
						if (!child.stdin!.write(payload)) {
							socket.pause();
							child.stdin!.once('drain', () => socket.resume());
						}
					});
					socket.on('data', (chunk: Buffer) => {
						try {
							if (frames.push(chunk)) done();
						} catch (error) {
							fail(error);
						}
					});
					socket.once('end', () => fail(new Error('The sender stopped before the end')));
					socket.once('error', fail);
					socket.once('close', () => fail(new Error('The connection broke')));
					child.stdin!.once('error', fail);
					socket.resume();
				});
				child.stdin!.end();
				const code = await exited;
				const sha256 = meter.hash.digest('hex');
				if (code !== 0) {
					const why = errors.join('').trim().split('\n').slice(-3).join(' ').slice(0, 300);
					socket.end(`error tar exited with ${code}\n`);
					throw new Error(`Unpacking failed (tar exited with ${code})${why ? `: ${why}` : ''}`);
				}
				socket.end(`ok ${meter.bytes} ${sha256}\n`);
				resolve({ bytes: meter.bytes, sha256 });
			} finally {
				clearInterval(ticker);
				if (child.exitCode === null) child.kill();
			}
		};
		server.on('error', reject);
		server.listen(options.port ?? TRANSFER_PORT, options.host ?? '0.0.0.0', () =>
			io.emit({ state: 'listening', port: (server.address() as net.AddressInfo).port })
		);
	});
}

/** Opens a connection and says who we are; resolves once the receiver answers `ready`. */
async function hello(
	host: string,
	port: number,
	line: string,
	timeoutMs: number
): Promise<net.Socket> {
	const socket = await new Promise<net.Socket>((resolve, reject) => {
		const s = net.connect({ host, port });
		const timer = setTimeout(() => s.destroy(new Error('Connecting timed out')), 15_000);
		s.once('connect', () => {
			clearTimeout(timer);
			resolve(s);
		});
		s.once('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
	socket.write(`${line}\n`);
	const answer = await readLine(socket, timeoutMs).catch((error: Error) => {
		socket.destroy();
		throw error;
	});
	if (answer === 'ready') return socket;
	socket.destroy();
	if (answer.startsWith('error ')) throw new FatalTransferError(answer.slice(6));
	throw new Error(`Unexpected answer: ${answer.slice(0, 100)}`);
}

/** The receiver said no: trying again won't help. */
export class FatalTransferError extends Error {}

/** Waits until the receiver answers, retrying while the mesh forwards come up. */
export async function probe(
	options: { host: string; port: number; token: string },
	io: TransferIo
): Promise<void> {
	const deadline = Date.now() + (io.reachMs ?? REACH_MS);
	let last: Error | null = null;
	while (Date.now() < deadline) {
		try {
			const socket = await hello(
				options.host,
				options.port,
				`${MAGIC} probe ${options.token} -`,
				30_000
			);
			socket.destroy();
			io.emit({ state: 'reachable' });
			return;
		} catch (error) {
			if (error instanceof FatalTransferError) throw error;
			last = error as Error;
			await sleep(io.retryMs ?? 3_000);
		}
	}
	throw new Error(`Couldn't reach the other node over the mesh${last ? ` (${last.message})` : ''}`);
}

/** Streams `dir` to the receiver as a tar archive and checks it arrived whole. */
export async function send(
	options: { dir: string; host: string; port: number; token: string },
	io: TransferIo
): Promise<{ bytes: number; sha256: string }> {
	const tar = io.spawnTar ?? defaultTar;
	const stallMs = io.stallMs ?? STALL_MS;
	const total = await archiveSize(options.dir);
	io.emit({ state: 'sending', total });
	const socket = await hello(
		options.host,
		options.port,
		`${MAGIC} data ${options.token} ${total}`,
		10 * 60_000
	);
	const child = tar(['-c', '--numeric-owner', '-f', '-', '-C', options.dir, '.']);
	const errors: string[] = [];
	child.stderr.on('data', (chunk: Buffer) => errors.push(chunk.toString('utf8')));
	const meter = new Meter();
	const ticker = setInterval(() => {
		io.emit({ bytes: meter.bytes, total });
		if (Date.now() - meter.last > stallMs) {
			socket.destroy(
				new Error(`Nothing could be sent for ${Math.round(stallMs / 60_000)} minutes`)
			);
		}
	}, io.progressMs ?? PROGRESS_MS);
	try {
		const exited = new Promise<number>((done) => child.on('close', (code) => done(code ?? 1)));
		const broken = new Promise<never>((_, fail) => {
			socket.once('error', fail);
			socket.once('close', () => fail(new Error('The connection closed before the copy finished')));
		});
		broken.catch(() => {});
		await Promise.race([
			new Promise<void>((done, fail) => {
				child.stdout!.on('data', (chunk: Buffer) => {
					meter.add(chunk);
					if (!socket.write(frame(chunk))) {
						child.stdout!.pause();
						socket.once('drain', () => child.stdout!.resume());
					}
				});
				child.stdout!.once('end', () => done());
				child.stdout!.once('error', fail);
			}),
			broken
		]);
		const code = await exited;
		if (code !== 0) {
			const why = errors.join('').trim().split('\n').slice(-3).join(' ').slice(0, 300);
			throw new Error(`Archiving failed (tar exited with ${code})${why ? `: ${why}` : ''}`);
		}
		const sha256 = meter.hash.digest('hex');
		socket.write(frame(Buffer.alloc(0)));
		const answer = await Promise.race([readLine(socket, 30 * 60_000), broken]);
		if (answer.startsWith('error ')) throw new Error(`The receiving node: ${answer.slice(6)}`);
		const [word, bytes, theirs] = answer.split(' ');
		if (word !== 'ok' || Number(bytes) !== meter.bytes || theirs !== sha256) {
			throw new Error(
				`The copy doesn't match: sent ${meter.bytes} bytes (${sha256.slice(0, 12)}…), received ${bytes} (${(theirs ?? '').slice(0, 12)}…)`
			);
		}
		return { bytes: meter.bytes, sha256 };
	} finally {
		clearInterval(ticker);
		if (child.exitCode === null) child.kill();
		socket.destroy();
	}
}

/**
 * `agent.mjs transfer <probe|send|receive>`, inside the helper. The job comes
 * in TRAMLINE_TRANSFER (JSON). Progress goes to stdout, one JSON object per
 * line, and the last line says how it ended.
 */
export async function runTransfer(role: string | undefined): Promise<number> {
	const emit = (event: Record<string, unknown>) =>
		process.stdout.write(JSON.stringify(event) + '\n');
	try {
		const job = JSON.parse(process.env.TRAMLINE_TRANSFER || '{}') as {
			host?: string;
			port?: number;
			token?: string;
		};
		if (!job.token) throw new Error('No transfer token');
		if (role === 'receive') {
			const result = await receive({ dir: '/data', token: job.token }, { emit });
			emit({ done: true, ...result });
		} else if (role === 'probe' || role === 'send') {
			if (!job.host || !job.port) throw new Error('No receiver to send to');
			const target = { host: job.host, port: job.port, token: job.token };
			if (role === 'probe') {
				await probe(target, { emit });
				emit({ done: true });
			} else {
				const result = await send({ ...target, dir: '/data' }, { emit });
				emit({ done: true, ...result });
			}
		} else throw new Error(`Unknown transfer role ${role}`);
		return 0;
	} catch (error) {
		emit({ error: error instanceof Error ? error.message : String(error) });
		return 1;
	}
}
