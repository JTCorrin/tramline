import { REGISTRY_SCRYPT } from '@tramline/contracts';
import { scrypt, timingSafeEqual } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import http from 'node:http';

/**
 * The registry gate: the only way into the install's image registry. The
 * registry itself (distribution) runs without authentication on a network
 * only the gate shares, and the gate decides who may do what:
 *
 * - every node signs in with its own password (the gate knows only their
 *   scrypt hashes);
 * - every node may pull any of the install's images (`tramline/...`);
 * - a node may push only to the repositories of the builds it's running, and
 *   tag only those builds' images, so one node can't replace what another
 *   pulls (and images are pulled by digest anyway);
 * - nothing deletes through it: clean-ups happen on the registry's disk,
 *   while the gate is read-only.
 *
 * It runs from the agent's own image (`registry-gate` mode), and reads its
 * config from a file the agent rewrites as builds come and go.
 */

export const GATE_CONFIG_PATH = '/etc/tramline/registry-gate.json';
/** What the gate listens on inside its container. */
export const GATE_PORT = 5000;

export interface GateGrant {
	username: string;
	/** Hex scrypt of the node's password (`REGISTRY_SCRYPT`, salted with its username). */
	passwordScrypt: string;
	/** The images this node may push: a repository, and the one tag it may set there. */
	push: { repository: string; tag: string }[];
}

export interface GateConfig {
	/** The registry, e.g. `http://registry:5000`. */
	upstream: string;
	/** Refuses pushes, while the registry is being cleaned up. */
	readOnly: boolean;
	grants: GateGrant[];
}

const NAME = /[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*/.source;
const ROUTE = new RegExp(`^/v2/(${NAME})/(manifests|blobs|tags|referrers)(?:/(.*))?$`);
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const OWN = /^tramline\//;

export type Verdict =
	| { allow: true; username: string; path: string }
	| {
			allow: false;
			status: number;
			code: string;
			message: string;
			headers?: Record<string, string>;
	  };

const deny = (status: number, code: string, message: string, headers?: Record<string, string>) =>
	({ allow: false, status, code, message, ...(headers ? { headers } : {}) }) as const;

/** The scrypt of a password, as the control plane makes it for each grant. */
function derive(password: string, salt: string) {
	const { N, r, p, keyLength } = REGISTRY_SCRYPT;
	return new Promise<Buffer>((resolve, reject) =>
		scrypt(password, salt, keyLength, { N, r, p }, (error, key) =>
			error ? reject(error) : resolve(key)
		)
	);
}

/**
 * Credentials that signed in, by their `Authorization` header, with the hash
 * they matched: scrypt is slow on purpose, and a push makes many requests.
 * Only signed-in credentials are kept, and only while their grant's hash stays.
 */
export class SignIns {
	#known = new Map<string, { username: string; hash: string }>();

	/** The grant these credentials sign in as, or null. */
	async check(config: GateConfig, authorization: string | undefined): Promise<GateGrant | null> {
		const header = authorization ?? '';
		const known = this.#known.get(header);
		if (known) {
			const grant = config.grants.find((g) => g.username === known.username);
			if (grant?.passwordScrypt === known.hash) return grant;
			this.#known.delete(header);
		}
		const grant = await signIn(config, header);
		if (grant) {
			// a node's credentials don't change while its grant doesn't: few entries
			if (this.#known.size > 1000) this.#known.clear();
			this.#known.set(header, { username: grant.username, hash: grant.passwordScrypt });
		}
		return grant;
	}
}

/** The grant whose password this is, or null. */
export async function signIn(config: GateConfig, authorization: string | undefined) {
	const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authorization ?? '');
	if (!match) return null;
	const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
	const colon = decoded.indexOf(':');
	if (colon < 1) return null;
	const username = decoded.slice(0, colon);
	const grant = config.grants.find((g) => g.username === username);
	if (!grant) return null;
	const hash = await derive(decoded.slice(colon + 1), username);
	const expected = Buffer.from(grant.passwordScrypt, 'hex');
	return expected.length === hash.length && timingSafeEqual(expected, hash) ? grant : null;
}

/**
 * Whether a request may go through to the registry, and the path it goes
 * through with (a cross-repository mount from outside the install's own
 * images is dropped, so the upload happens the ordinary way).
 */
export function authorize(
	config: GateConfig,
	method: string,
	url: string,
	grant: GateGrant | null
): Verdict {
	if (!grant) {
		return deny(401, 'UNAUTHORIZED', 'sign in with this node’s registry credentials', {
			'www-authenticate': 'Basic realm="Tramline registry"'
		});
	}
	const parsed = new URL(url, 'http://gate');
	const path = parsed.pathname;
	const reading = method === 'GET' || method === 'HEAD';
	if (path === '/v2/' || path === '/v2') {
		return reading
			? { allow: true, username: grant.username, path: '/v2/' }
			: deny(405, 'UNSUPPORTED', 'not supported');
	}
	const route = ROUTE.exec(path);
	if (!route) return deny(403, 'DENIED', 'not allowed through the gate');
	const [, repository, kind, rest = ''] = route as unknown as [string, string, string, string?];
	if (!OWN.test(repository)) return deny(403, 'DENIED', 'only the install’s own images are here');

	// a manifest, a blob, tags, or how an upload is going (which only its pusher knows the ID of)
	if (reading) return { allow: true, username: grant.username, path: url };
	if (kind === 'tags' || kind === 'referrers') return deny(405, 'UNSUPPORTED', 'not supported');
	if (method === 'DELETE' && !(kind === 'blobs' && rest.startsWith('uploads/'))) {
		return deny(403, 'DENIED', 'images are only deleted by the clean-up');
	}

	// everything from here writes: an upload, or a manifest
	const mayPush = grant.push.filter((p) => p.repository === repository);
	if (!mayPush.length) {
		return deny(403, 'DENIED', `this node isn’t building anything for ${repository}`);
	}
	if (config.readOnly) {
		return deny(503, 'UNAVAILABLE', 'the registry is being cleaned up; try again in a minute', {
			'retry-after': '30'
		});
	}
	if (kind === 'manifests') {
		if (method !== 'PUT') return deny(405, 'UNSUPPORTED', 'not supported');
		// a manifest by its digest names nothing; a tag must be one of this node's builds
		if (!DIGEST.test(rest) && !mayPush.some((p) => p.tag === rest)) {
			return deny(403, 'DENIED', `this node may not tag ${repository}:${rest}`);
		}
		return { allow: true, username: grant.username, path: url };
	}
	if (!rest.startsWith('uploads/') && rest !== 'uploads') {
		return deny(405, 'UNSUPPORTED', 'not supported');
	}
	// mounting a blob from another of the install's repositories is a read of it, which any node may do
	const from = parsed.searchParams.get('from');
	if (parsed.searchParams.has('mount') && (!from || !OWN.test(from))) {
		parsed.searchParams.delete('mount');
		parsed.searchParams.delete('from');
		return {
			allow: true,
			username: grant.username,
			path: `${parsed.pathname}${parsed.search}`
		};
	}
	return { allow: true, username: grant.username, path: url };
}

const errorBody = (code: string, message: string) =>
	JSON.stringify({ errors: [{ code, message, detail: null }] });

/** Holds the config, reading the file again whenever it changes. */
export class GateConfigFile {
	#mtime = -1;
	#config: GateConfig | null = null;

	constructor(private path: string) {}

	get(): GateConfig | null {
		let fd: number | null = null;
		try {
			// one open file for the check and the read, so they see the same file
			fd = openSync(this.path, 'r');
			const mtime = fstatSync(fd).mtimeMs;
			if (mtime !== this.#mtime) {
				this.#config = JSON.parse(readFileSync(fd, 'utf8')) as GateConfig;
				this.#mtime = mtime;
			}
		} catch {
			// not written yet, or half written: keep what we had
		} finally {
			if (fd !== null) closeSync(fd);
		}
		return this.#config;
	}
}

/** A request's own text, for a log line: no line breaks or other control characters. */
const printable = (value: string) =>
	[...value.replace(/[\r\n]/g, '?')]
		.map((c) => (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f ? '?' : c))
		.join('');

/** The gate's HTTP server: authorizes each request, then streams it to the registry and back. */
export function createGate(config: () => GateConfig | null, log = console.error) {
	const signIns = new SignIns();
	const server = http.createServer(async (request, response) => {
		const send = (status: number, code: string, message: string, headers = {}) => {
			response.writeHead(status, {
				'content-type': 'application/json',
				'docker-distribution-api-version': 'registry/2.0',
				...headers
			});
			response.end(errorBody(code, message));
		};
		const current = config();
		if (!current) return send(503, 'UNAVAILABLE', 'the registry is starting');
		// the body waits while the credentials are checked
		request.pause();
		const grant = await signIns.check(current, request.headers.authorization).catch(() => null);
		const verdict = authorize(current, request.method ?? 'GET', request.url ?? '/', grant);
		if (!verdict.allow) {
			// a request body nobody reads would hold the connection up
			request.resume();
			return send(verdict.status, verdict.code, verdict.message, verdict.headers);
		}
		const upstream = new URL(current.upstream);
		const headers = { ...request.headers, host: upstream.host };
		delete headers.authorization;
		const forward = http.request(
			{
				hostname: upstream.hostname,
				port: upstream.port,
				method: request.method,
				path: verdict.path,
				headers
			},
			(answer) => {
				response.writeHead(answer.statusCode ?? 502, answer.headers);
				answer.pipe(response);
			}
		);
		forward.on('error', (error) => {
			log(
				`[registry-gate] ${printable(`${request.method} ${verdict.path}`)}: ${printable(error.message)}`
			);
			if (!response.headersSent) send(502, 'UNAVAILABLE', 'the registry is not answering');
			else response.destroy();
		});
		request.pipe(forward);
	});
	// layers can be large and the mesh slow: no deadline on a request's body
	server.requestTimeout = 0;
	return server;
}

/** `registry-gate` mode: serve until the container stops. */
export async function runRegistryGate(path = GATE_CONFIG_PATH) {
	const file = new GateConfigFile(path);
	const server = createGate(() => file.get());
	await new Promise<void>((resolve) => server.listen(GATE_PORT, resolve));
	console.log(`[registry-gate] listening on ${GATE_PORT}`);
	await new Promise(() => {});
}
