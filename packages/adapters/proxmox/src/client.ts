import { AdapterError, pollUntil } from '@tramline/adapter-sdk';
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';

/**
 * A small client for the Proxmox VE API (`/api2/json`), authenticated with an
 * API token. A private CA can be supplied for self-signed Proxmox hosts.
 * Chain, expiry and hostname validation always run; an optional SHA-256
 * fingerprint adds certificate pinning on top of those checks.
 */

export interface Connection {
	url: string;
	tokenId: string;
	tokenSecret: string;
	fingerprint?: string;
	caCertificate?: string;
}

export interface ProxmoxClientOptions {
	pollMs?: number;
	taskTimeoutMs?: number;
	/** Allow connecting to loopback addresses (for tests only). */
	allowLoopback?: boolean;
}

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const normalize = (fingerprint: string) => fingerprint.replace(/[^0-9a-f]/gi, '').toUpperCase();

function extractMappedIpv4(ip: string): string | null {
	const lower = ip.toLowerCase();
	if (!lower.startsWith('::ffff:')) return null;
	const rest = lower.slice(7);
	if (isIP(rest) === 4) return rest;
	const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (!hex) return null;
	const hi = parseInt(hex[1]!, 16);
	const lo = parseInt(hex[2]!, 16);
	return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

export function isBlockedProxmoxIp(address: string, allowLoopback = false): boolean {
	const clean = address
		.replace(/^\[|\]$/g, '')
		.split('%')[0]!
		.toLowerCase();
	const mapped = extractMappedIpv4(clean);
	const target = mapped ?? clean;
	const family = isIP(target);
	if (family === 4) {
		const [a, b, c, d] = target.split('.').map(Number) as [number, number, number, number];
		if (a === 0) return true; // 0.0.0.0/8 unspecified
		if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
		if (a === 168 && b === 63 && c === 129 && d === 16) return true; // Azure WireServer
		if (!allowLoopback && a === 127) return true; // 127.0.0.0/8 loopback
		return false;
	}
	if (family === 6) {
		if (target === '::' || /^0(:0)*$/.test(target)) return true; // unspecified
		if (!allowLoopback && (target === '::1' || /^(0:){7}0*1$/.test(target))) return true; // loopback
		if (/^fe[89ab][0-9a-f]:/.test(target)) return true; // fe80::/10 link-local
		if (target === 'fd00:ec2::254') return true; // AWS IPv6 IMDS
		return false;
	}
	return false;
}

type Params = Record<string, string | number | boolean | undefined>;

export class ProxmoxClient {
	readonly base: URL;

	constructor(
		private connection: Connection,
		private options: ProxmoxClientOptions = {}
	) {
		const url = new URL(connection.url);
		if (url.protocol !== 'https:')
			throw new AdapterError('The Proxmox URL must start with https://');
		if (url.username || url.password) {
			throw new AdapterError('The Proxmox URL must not contain embedded credentials');
		}
		const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
		if (!options.allowLoopback && (host === 'localhost' || host.endsWith('.localhost'))) {
			throw new AdapterError('The Proxmox URL cannot point at localhost');
		}
		if (isIP(host) && isBlockedProxmoxIp(host, options.allowLoopback)) {
			throw new AdapterError(`The Proxmox URL cannot point at ${url.hostname}`);
		}
		this.base = new URL('/api2/json/', url);
	}

	get<T>(path: string, params?: Params) {
		return this.#call<T>('GET', path, params);
	}

	post<T>(path: string, params?: Params) {
		return this.#call<T>('POST', path, params);
	}

	put<T>(path: string, params?: Params) {
		return this.#call<T>('PUT', path, params);
	}

	delete<T>(path: string, params?: Params) {
		return this.#call<T>('DELETE', path, params);
	}

	/** Waits for a task (a clone, a start, a delete) to finish, and fails if it did. */
	async wait(node: string, upid: string) {
		await pollUntil<true>(
			async () => {
				const task = await this.get<{ status: string; exitstatus?: string }>(
					`nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`
				);
				if (task.status !== 'stopped') return null;
				// a task that finished but logged warnings ends with "WARNINGS: <count>"; a
				// shutdown that had to force the VM off is one
				if (task.exitstatus !== 'OK' && !/^WARNINGS: \d+$/.test(task.exitstatus ?? '')) {
					throw new AdapterError(`A Proxmox task failed: ${task.exitstatus ?? 'unknown error'}`);
				}
				return true;
			},
			{
				pollMs: this.options.pollMs ?? 2_000,
				timeoutMs: this.options.taskTimeoutMs ?? 10 * 60_000,
				timeoutMessage: 'A Proxmox task took too long'
			}
		);
	}

	async #call<T>(method: string, path: string, params: Params = {}): Promise<T> {
		const url = new URL(path, this.base);
		if (url.origin !== this.base.origin || !url.pathname.startsWith(this.base.pathname)) {
			throw new AdapterError('The Proxmox API path must stay within /api2/json/ on its host');
		}
		const form = new URLSearchParams();
		for (const [key, value] of Object.entries(params)) {
			if (value === undefined) continue;
			const text = typeof value === 'boolean' ? (value ? '1' : '0') : String(value);
			if (method === 'GET' || method === 'DELETE') url.searchParams.set(key, text);
			else form.set(key, text);
		}
		const body = method === 'GET' || method === 'DELETE' ? undefined : form.toString();
		const { status, statusMessage, text } = await this.#send(method, url, body);
		if (status === 401) {
			throw new AdapterError('Proxmox rejected the API token; check its ID and secret');
		}
		if (status === 403) {
			throw new AdapterError(
				`The API token lacks a permission: ${statusMessage || 'permission check failed'}`
			);
		}
		if (status < 200 || status >= 300) {
			const detail = (() => {
				try {
					const errors = (JSON.parse(text) as { errors?: Record<string, string> }).errors;
					return errors ? Object.values(errors).join('; ') : '';
				} catch {
					return '';
				}
			})();
			throw new AdapterError(
				`Proxmox answered ${status}${statusMessage ? ` ${statusMessage}` : ''}${detail ? `: ${detail}` : ''}`
			);
		}
		try {
			return (JSON.parse(text) as { data: T }).data;
		} catch {
			throw new AdapterError('Proxmox returned a response that isn’t valid JSON');
		}
	}

	#send(method: string, url: URL, body?: string) {
		const pinned = this.connection.fingerprint ? normalize(this.connection.fingerprint) : null;
		const allowLoopback = this.options.allowLoopback === true;
		const safeLookup = (
			hostname: string,
			opts: LookupOptions,
			cb: (
				err: NodeJS.ErrnoException | null,
				address: string | LookupAddress[],
				family?: number
			) => void
		) => {
			dnsLookup(hostname, opts, (err, address, family) => {
				if (err) return cb(err, address as string, family);
				const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
				for (const ip of list) {
					if (isBlockedProxmoxIp(ip, allowLoopback)) {
						return cb(
							new AdapterError(
								`${hostname} resolves to a blocked address (${ip})`
							) as unknown as NodeJS.ErrnoException,
							''
						);
					}
				}
				return cb(null, address, family);
			});
		};
		return new Promise<{ status: number; statusMessage: string; text: string }>(
			(resolve, reject) => {
				const req = request(
					url,
					{
						method,
						lookup: safeLookup as Parameters<typeof request>[1]['lookup'],
						headers: {
							authorization: `PVEAPIToken=${this.connection.tokenId}=${this.connection.tokenSecret}`,
							...(body !== undefined
								? {
										'content-type': 'application/x-www-form-urlencoded',
										'content-length': Buffer.byteLength(body)
									}
								: {})
						},
						timeout: 30_000,
						rejectUnauthorized: true,
						ca: this.connection.caCertificate || undefined,
						// Do not reuse a TLS session authenticated with another account's pin.
						agent: false,
						checkServerIdentity: (host, cert) => {
							const error = checkServerIdentity(host, cert);
							if (error) return error;
							if (pinned && normalize(cert.fingerprint256 ?? '') !== pinned) {
								return new AdapterError(`${url.host}'s certificate doesn't match the fingerprint`);
							}
						}
					},
					(res) => {
						const chunks: Buffer[] = [];
						let total = 0;
						res.on('data', (chunk: Buffer) => {
							total += chunk.length;
							if (total > MAX_RESPONSE_BYTES) {
								req.destroy(new AdapterError('Proxmox response exceeded the size limit'));
								return;
							}
							chunks.push(chunk);
						});
						res.on('end', () =>
							resolve({
								status: res.statusCode ?? 0,
								statusMessage: res.statusMessage ?? '',
								text: Buffer.concat(chunks).toString()
							})
						);
						res.on('error', reject);
					}
				);
				req.on('timeout', () =>
					req.destroy(new AdapterError(`${url.host} did not answer in time`))
				);
				req.on('error', (error) =>
					reject(
						error instanceof AdapterError
							? error
							: new AdapterError(`Couldn't reach ${url.host}: ${error.message}`)
					)
				);
				req.end(body);
			}
		);
	}
}
