import {
	BUCKET_RELAY_MAX_BYTES,
	type BackupVia,
	type BucketRelayResult,
	type DesiredBucketRequest,
	type DesiredState
} from '@tramline/contracts';
import { createReadStream, createWriteStream, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { tarOf } from './backups';
import { LABELS, type ContainerRuntime, type ManagedContainer } from './runtime';

/**
 * The object browser's requests to self-hosted buckets. The control plane
 * signs each S3 request; the agent sends it to the Garage container it's
 * for. The agent's own container isn't on environment networks (and
 * shouldn't be: joining one could move its default route), so requests go
 * from a relay container: this agent's image, attached to the networks of
 * the Garage containers it has been asked to reach, listening on nothing,
 * with no capabilities and no volumes. It's removed once idle.
 *
 * Each request runs `agent.mjs relay-request` in it, which makes the one
 * HTTP request and prints the response as JSON. A request body goes in as a
 * file first, since it can be bigger than an environment variable can hold.
 */

/** The relay container goes this long after its last request. */
export const RELAY_IDLE_MS = 10 * 60_000;
/** How long one request may take, in the relay. */
export const RELAY_REQUEST_TIMEOUT_MS = 25_000;
/** A backup transfer through the relay gives up after this long without a byte. */
export const RELAY_TRANSFER_IDLE_MS = 120_000;
/** Where the agent's program is in its image. */
export const AGENT_ENTRY = '/opt/tramline/agent.mjs';

export const relayName = (nodeId: string) => `tramline-relay-${nodeId}`;

/** What `relay-request` is given, in `TRAMLINE_RELAY`. */
export interface RelaySpec {
	host: string;
	port: number;
	method: string;
	path: string;
	headers: Record<string, string>;
	/** A file with the body, which `relay-request` deletes; null for none. */
	bodyFile: string | null;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Makes one HTTP request and resolves with the response, the body at most `max` bytes. */
export function relayRequest(
	spec: RelaySpec,
	body: Buffer | null,
	max = BUCKET_RELAY_MAX_BYTES,
	timeoutMs = RELAY_REQUEST_TIMEOUT_MS
): Promise<BucketRelayResult> {
	return new Promise((resolve) => {
		let settled = false;
		const settle = (result: BucketRelayResult) => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		const request = http.request(
			{
				host: spec.host,
				port: spec.port,
				method: spec.method,
				path: spec.path,
				headers: {
					...spec.headers,
					...(body ? { 'content-length': String(body.length) } : {})
				},
				timeout: timeoutMs
			},
			(response) => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on('data', (chunk: Buffer) => {
					size += chunk.length;
					if (size > max) {
						request.destroy();
						settle({
							ok: false,
							error: `It's bigger than the ${max / 1024 / 1024} MiB the object browser carries through a node: use an S3 client for it`
						});
						return;
					}
					chunks.push(chunk);
				});
				response.on('error', (error) => settle({ ok: false, error: errorMessage(error) }));
				response.on('end', () => {
					const headers: Record<string, string> = {};
					for (const [name, value] of Object.entries(response.headers)) {
						if (value !== undefined)
							headers[name] = Array.isArray(value) ? value.join(', ') : value;
					}
					settle({
						ok: true,
						status: response.statusCode ?? 502,
						headers,
						body: Buffer.concat(chunks).toString('base64')
					});
				});
			}
		);
		request.on('timeout', () => {
			request.destroy();
			settle({ ok: false, error: 'Garage did not answer in time' });
		});
		request.on('error', (error) =>
			settle({ ok: false, error: `Couldn't reach Garage: ${errorMessage(error)}` })
		);
		request.end(body ?? undefined);
	});
}

/** Where the agent puts body files in the relay container. */
export const RELAY_BODY_DIR = '/tmp';
const BODY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A body file the agent put in the relay's directory, a plain name in it: never another path. */
export function relayBodyFile(file: string, dir = RELAY_BODY_DIR) {
	if (path.dirname(file) !== dir || !BODY_NAME.test(path.basename(file))) {
		throw new Error("That body file is not the relay's");
	}
	return file;
}

/** `agent.mjs relay-request`, inside the relay container: one request, its response on stdout. */
export async function runRelayRequest(
	env: NodeJS.ProcessEnv = process.env,
	out: NodeJS.WritableStream = process.stdout,
	bodyDir = RELAY_BODY_DIR
) {
	let result: BucketRelayResult;
	try {
		const spec = JSON.parse(env.TRAMLINE_RELAY ?? '') as RelaySpec;
		let body: Buffer | null = null;
		if (spec.bodyFile) {
			const file = relayBodyFile(spec.bodyFile, bodyDir);
			body = readFileSync(file);
			rmSync(file, { force: true });
		}
		result = await relayRequest(spec, body);
	} catch (error) {
		result = { ok: false, error: errorMessage(error) };
	}
	await new Promise<void>((resolve) => out.write(JSON.stringify(result), () => resolve()));
}

/**
 * `agent.mjs relay-transfer`, inside the relay container: a backup's upload
 * (the body from a file, which it then deletes) or download (the response
 * on stdout), streamed. Exits 0 on a 2xx; otherwise says why on stderr.
 */
export async function runRelayTransfer(
	env: NodeJS.ProcessEnv = process.env,
	out: NodeJS.WritableStream = process.stdout,
	err: NodeJS.WritableStream = process.stderr,
	bodyDir = RELAY_BODY_DIR
): Promise<number> {
	let spec: RelaySpec | null = null;
	try {
		spec = JSON.parse(env.TRAMLINE_RELAY ?? '') as RelaySpec;
		const bodyFile = spec.bodyFile && relayBodyFile(spec.bodyFile, bodyDir);
		const size = bodyFile ? statSync(bodyFile).size : null;
		const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
			const request = http.request({
				host: spec!.host,
				port: spec!.port,
				method: spec!.method,
				path: spec!.path,
				headers: { ...spec!.headers, ...(size !== null ? { 'content-length': String(size) } : {}) },
				timeout: RELAY_TRANSFER_IDLE_MS
			});
			request.on('response', resolve);
			request.on('timeout', () => request.destroy(new Error('The bucket stopped answering')));
			request.on('error', reject);
			if (bodyFile) createReadStream(bodyFile).on('error', reject).pipe(request);
			else request.end();
		});
		const status = response.statusCode ?? 502;
		if (status < 200 || status >= 300) {
			let text = '';
			for await (const chunk of response) if (text.length < 2048) text += String(chunk);
			const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
			err.write(`HTTP ${status}${code ? ` ${code}` : ''}\n`);
			return 1;
		}
		// a download's body is the backup; an upload's is nothing to keep
		if (spec.method === 'GET') await pipeline(response, out, { end: false });
		else for await (const _ of response); // drain
		return 0;
	} catch (error) {
		err.write(`Couldn't reach the bucket: ${errorMessage(error)}\n`);
		return 1;
	} finally {
		if (spec?.bodyFile) {
			try {
				rmSync(relayBodyFile(spec.bodyFile, bodyDir), { force: true });
			} catch {
				// not the relay's file: leave it
			}
		}
	}
}

export interface RelayOptions {
	/** The agent's own image, which the relay runs. */
	image: string;
	nodeId: () => string;
	now?: () => number;
}

/**
 * Sends the control plane's object browser requests, each once. A request
 * may only reach a Garage container this node runs (one with a bucket, in
 * the desired state), on that container's own network.
 */
export class BucketRelay {
	#started = new Set<string>();
	#lastUsed = 0;
	/** Backup transfers under way, which the idle sweep waits for. */
	#transfers = 0;
	#ready: Promise<void> | null = null;

	constructor(
		private runtime: ContainerRuntime,
		private options: RelayOptions
	) {}

	#now() {
		return this.options.now?.() ?? Date.now();
	}

	/**
	 * Starts the requests it hasn't started, resolving each into `answer`, and
	 * forgets the ones the control plane no longer lists.
	 */
	sync(desired: DesiredState, answer: (id: string, result: BucketRelayResult) => Promise<void>) {
		const wanted = new Set(desired.bucketRequests.map((r) => r.id));
		for (const id of this.#started) if (!wanted.has(id)) this.#started.delete(id);
		const started: Promise<void>[] = [];
		for (const request of desired.bucketRequests) {
			if (this.#started.has(request.id)) continue;
			this.#started.add(request.id);
			started.push(
				this.send(desired, request)
					.catch((error): BucketRelayResult => ({ ok: false, error: errorMessage(error) }))
					.then((result) => answer(request.id, result))
			);
		}
		return Promise.all(started);
	}

	async send(desired: DesiredState, request: DesiredBucketRequest): Promise<BucketRelayResult> {
		this.#lastUsed = this.#now();
		const garage = desired.containers.find(
			(c) => c.name === request.container && c.bucket && c.network === request.network
		);
		if (!garage) {
			return { ok: false, error: `${request.container} isn't a bucket this node runs` };
		}
		const address = (await this.runtime.addresses(request.container))[request.network];
		if (!address) return { ok: false, error: "The bucket's Garage isn't running here" };

		const name = relayName(this.options.nodeId());
		await this.#ensure(name, request.network);
		const bodyFile = request.body ? `${RELAY_BODY_DIR}/tramline-relay-${request.id}` : null;
		if (bodyFile) {
			await this.runtime.putFile(name, bodyFile, Buffer.from(request.body!, 'base64'), 0o600);
		}
		const spec: RelaySpec = {
			host: address,
			port: request.port,
			method: request.method,
			path: request.path,
			headers: request.headers,
			bodyFile
		};
		const stdout = new PassThrough();
		const chunks: Buffer[] = [];
		stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
		const errors: string[] = [];
		const code = await this.runtime.execStream(name, ['node', AGENT_ENTRY, 'relay-request'], {
			env: { TRAMLINE_RELAY: JSON.stringify(spec) },
			stdout,
			onLine: (stream, line) => {
				if (stream === 'stderr' && errors.length < 20) errors.push(line);
			}
		});
		this.#lastUsed = this.#now();
		const output = Buffer.concat(chunks).toString('utf8');
		if (code !== 0 || !output) {
			return { ok: false, error: errors.at(-1) || `The relay exited with ${code}` };
		}
		return JSON.parse(output) as BucketRelayResult;
	}

	/**
	 * Moves a backup between a file here and a self-hosted bucket, through the
	 * relay on the bucket's environment network: an upload (`PUT`) from
	 * `file`, or a download (`GET`) into it. `url` is presigned for the
	 * bucket's private name; it goes to `via.container` (its Garage, or the
	 * mesh link to it), which must be one this node runs on that network.
	 */
	async transfer(
		desired: DesiredState,
		via: BackupVia,
		request: { method: 'PUT' | 'GET'; url: string; file: string }
	) {
		const known =
			desired.containers.some(
				(c) => c.name === via.container && c.bucket && c.network === via.network
			) ||
			(desired.mesh?.links ?? []).some(
				(l) => l.name === via.container && l.network === via.network
			);
		if (!known) throw new Error(`${via.container} isn't a bucket this node can reach`);
		const address = (await this.runtime.addresses(via.container))[via.network];
		if (!address) throw new Error(`${via.container} isn't running on ${via.network}`);

		this.#transfers++;
		this.#lastUsed = this.#now();
		try {
			const name = relayName(this.options.nodeId());
			await this.#ensure(name, via.network);
			const url = new URL(request.url);
			let bodyFile: string | null = null;
			if (request.method === 'PUT') {
				// streamed into the relay as an archive, then out of it to the bucket
				bodyFile = `${RELAY_BODY_DIR}/${path.basename(request.file)}`;
				await this.runtime.putArchive(
					name,
					RELAY_BODY_DIR,
					tarOf(path.basename(request.file), request.file)
				);
			}
			const spec: RelaySpec = {
				host: address,
				port: via.port,
				method: request.method,
				path: `${url.pathname}${url.search}`,
				// signed for the private name, whatever address it's sent to
				headers: {
					host: url.host,
					...(request.method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {})
				},
				bodyFile
			};
			const errors: string[] = [];
			const stdout =
				request.method === 'GET'
					? createWriteStream(request.file)
					: new Writable({ write: (_chunk, _encoding, done) => done() });
			const written = new Promise<void>((resolve, reject) => {
				stdout.on('finish', resolve).on('error', reject);
			});
			const code = await this.runtime.execStream(name, ['node', AGENT_ENTRY, 'relay-transfer'], {
				env: { TRAMLINE_RELAY: JSON.stringify(spec) },
				stdout,
				onLine: (stream, line) => {
					if (stream === 'stderr' && errors.length < 20) errors.push(line);
				}
			});
			await written;
			if (code !== 0) {
				throw new Error(
					`${request.method === 'PUT' ? 'Upload' : 'Download'} failed: ${errors.at(-1) || `the relay exited with ${code}`}`
				);
			}
		} finally {
			this.#transfers--;
			this.#lastUsed = this.#now();
		}
	}

	/** The relay container running, on `network`; one at a time, so two requests don't both make it. */
	async #ensure(name: string, network: string) {
		const previous = this.#ready ?? Promise.resolve();
		const next = previous
			.catch(() => {})
			.then(async () => {
				const current = (await this.runtime.list()).find((c) => c.name === name);
				if (current && current.status !== 'running') await this.runtime.remove(name);
				if (!current || current.status !== 'running') {
					if (!(await this.runtime.hasImage(this.options.image))) {
						await this.runtime.pull(this.options.image);
					}
					await this.runtime.run({
						name,
						image: this.options.image,
						cmd: ['relay'],
						env: {},
						network,
						aliases: [],
						restart: { name: 'no', maxRetries: 0 },
						security: {
							capabilities: [],
							pidsLimit: 64,
							memoryMb: 256,
							// request bodies are written to /tmp
							readOnlyRootFilesystem: false
						},
						labels: {
							[LABELS.managed]: 'true',
							[LABELS.node]: this.options.nodeId(),
							[LABELS.role]: 'relay'
						}
					});
				} else if (!current.networks.includes(network)) {
					await this.runtime.connect(name, network);
				}
			});
		this.#ready = next;
		await next;
	}

	/** Removes the relay container once nothing has used it for a while. */
	async sweep(containers: ManagedContainer[]) {
		const relay = containers.find((c) => c.labels[LABELS.role] === 'relay');
		if (!relay || this.#transfers > 0 || this.#now() - this.#lastUsed < RELAY_IDLE_MS) return;
		await this.runtime.remove(relay.name);
	}
}
