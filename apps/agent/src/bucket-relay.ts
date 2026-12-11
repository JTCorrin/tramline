import {
	BUCKET_RELAY_MAX_BYTES,
	type BucketRelayResult,
	type DesiredBucketRequest,
	type DesiredState
} from '@tramline/contracts';
import { readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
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
		if (!relay || this.#now() - this.#lastUsed < RELAY_IDLE_MS) return;
		await this.runtime.remove(relay.name);
	}
}
