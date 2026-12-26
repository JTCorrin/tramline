import { CERTIFICATE_DIR, type DesiredState } from '@tramline/contracts';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pack } from 'tar-stream';
import { errorMessage, writeFileAtomic } from './fs';
import type { ContainerRuntime, ManagedContainer } from './runtime';

/** How often the ingress is asked for a certificate there isn't one of yet, and for a renewed one. */
export const MISSING_CHECK_MS = 5_000;
export const RENEWED_CHECK_MS = 5 * 60_000;

interface Issued {
	/** PEM: the domain's certificate, then the ones that vouch for it. */
	cert: string;
	key: string;
	expiresAt: Date;
	fingerprint: string;
}

const BREAK = '=====tramline=====';
/** Prints every certificate Caddy keeps for a domain (one per authority), each with its key. */
const READ = `for d in /data/caddy/certificates/*/"$1"; do [ -f "$d/$1.crt" ] && [ -f "$d/$1.key" ] || continue; cat "$d/$1.crt" "$d/$1.key"; echo; echo ${BREAK}; done; true`;

const PEM = /-----BEGIN ([A-Z ]+)-----[\s\S]+?-----END \1-----/g;

/** A certificate and key that belong together and are for this domain, or null. */
export function parseIssued(host: string, text: string): Issued | null {
	const blocks = [...text.matchAll(PEM)];
	const chain = blocks.filter((b) => b[1] === 'CERTIFICATE').map((b) => b[0]);
	const key = blocks.find((b) => b[1]!.endsWith('PRIVATE KEY'))?.[0];
	if (!chain.length || !key) return null;
	try {
		const leaf = new X509Certificate(chain[0]!);
		if (!leaf.checkHost(host) || !leaf.checkPrivateKey(createPrivateKey(key))) return null;
		return {
			cert: `${chain.join('\n')}\n`,
			key: `${key}\n`,
			expiresAt: new Date(leaf.validTo),
			fingerprint: leaf.fingerprint256
		};
	} catch {
		return null;
	}
}

/**
 * Gives services the certificate of their own domain. The ingress gets and
 * renews it, as it does for the domains it serves; this copies it from there
 * into the service's containers, again after each renewal. A copy stays in the
 * agent's state directory, because the ingress forgets its certificates when
 * it's replaced, and a service shouldn't be without one until it has another.
 */
export class Certificates {
	#issued = new Map<string, Issued>();
	#checkedAt = new Map<string, number>();
	/** What each container was last given, by its name and when it started. */
	#given = new Map<string, string>();
	/** Hand-outs under way, by the same: one that's stuck ends with a restart. */
	#giving = new Map<string, Promise<void>>();
	/** The domains last asked for; null until the first look, which clears up after a restart. */
	#wanted: string | null = null;

	constructor(
		private runtime: ContainerRuntime,
		private options: {
			stateDir: string;
			ingress: () => string;
			now?: () => number;
			log?: (message: string) => void;
		}
	) {}

	#now() {
		return (this.options.now ?? Date.now)();
	}

	async sync(desired: DesiredState, containers: ManagedContainer[]) {
		const wanted = desired.certificates ?? [];
		const hosts = new Set(wanted.map((c) => c.host));
		this.#forgetAllBut(hosts);
		const running = new Map(
			containers.filter((c) => c.status === 'running').map((c) => [c.name, c])
		);
		const current = new Set<string>();
		for (const { host, containers: names } of wanted) {
			const issued = await this.#certificate(host, running.has(this.options.ingress()));
			for (const name of names) {
				const container = running.get(name);
				if (!container) continue;
				const id = `${name} ${container.startedAt}`;
				current.add(id);
				if (!issued || this.#given.get(id) === issued.fingerprint || this.#giving.has(id)) {
					continue;
				}
				// not waited for: a container that's stuck must not hold up the others, or the node
				const giving = this.#give(name, issued)
					.then(
						() => {
							this.#given.set(id, issued.fingerprint);
							this.options.log?.(`gave ${name} the certificate for ${host}`);
						},
						(error) =>
							this.options.log?.(`giving ${name} its certificate failed: ${errorMessage(error)}`)
					)
					.finally(() => this.#giving.delete(id));
				this.#giving.set(id, giving);
			}
		}
		for (const id of this.#given.keys()) if (!current.has(id)) this.#given.delete(id);
	}

	/** Waits for hand-outs under way (tests). */
	async settled() {
		await Promise.all(this.#giving.values());
	}

	report(desired: DesiredState) {
		return (desired.certificates ?? []).map(({ host }) => ({
			host,
			expiresAt: this.#issued.get(host)?.expiresAt.toISOString() ?? null
		}));
	}

	/** Drops what's kept for domains no longer asked for, private keys on disk included. */
	#forgetAllBut(hosts: Set<string>) {
		const wanted = [...hosts].sort().join(' ');
		if (wanted === this.#wanted) return;
		for (const kept of [this.#issued, this.#checkedAt]) {
			for (const host of kept.keys()) if (!hosts.has(host)) kept.delete(host);
		}
		const dir = path.join(this.options.stateDir, 'certificates');
		let files: string[] = [];
		try {
			files = readdirSync(dir);
		} catch {
			// none were ever kept
		}
		for (const file of files) {
			if (!hosts.has(file.replace(/\.pem$/, ''))) rmSync(path.join(dir, file), { force: true });
		}
		this.#wanted = wanted;
	}

	/** The newest certificate there is: the ingress's, or the copy kept from before. */
	async #certificate(host: string, ingressRuns: boolean): Promise<Issued | null> {
		const kept = this.#issued.get(host) ?? this.#load(host);
		if (kept) this.#issued.set(host, kept);
		const every = kept ? RENEWED_CHECK_MS : MISSING_CHECK_MS;
		if (!ingressRuns || this.#now() - (this.#checkedAt.get(host) ?? -Infinity) < every) {
			return kept;
		}
		this.#checkedAt.set(host, this.#now());
		const { output } = await this.runtime.exec(this.options.ingress(), [
			'sh',
			'-c',
			READ,
			'sh',
			host
		]);
		const newest = output
			.split(BREAK)
			.map((part) => parseIssued(host, part))
			.filter((issued) => issued !== null)
			.sort((a, b) => b.expiresAt.getTime() - a.expiresAt.getTime())[0];
		if (!newest || (kept && newest.expiresAt <= kept.expiresAt)) return kept;
		this.#issued.set(host, newest);
		this.#keep(host, newest);
		return newest;
	}

	#file(host: string) {
		// a hostname has no slashes, and is never just dots
		if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) throw new Error(`Not a domain: ${host}`);
		return path.join(this.options.stateDir, 'certificates', `${host}.pem`);
	}

	#load(host: string): Issued | null {
		try {
			const issued = parseIssued(host, readFileSync(this.#file(host), 'utf8'));
			return issued && issued.expiresAt.getTime() > this.#now() ? issued : null;
		} catch {
			return null;
		}
	}

	#keep(host: string, issued: Issued) {
		const file = this.#file(host);
		mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		writeFileAtomic(file, issued.cert + issued.key, { mode: 0o600 });
	}

	/** Writes both files at once, the key for only the user the container runs as. */
	async #give(container: string, issued: Issued) {
		const uid = await this.runtime.user(container);
		// when that isn't known, any user in the container may read the key: it's no use to one
		// who can't. Higher IDs may be the host's own numbering, which means nothing in there
		const known = uid !== null && uid < 65_536;
		const archive = pack();
		const parts = CERTIFICATE_DIR.split('/').filter(Boolean);
		for (let i = 2; i <= parts.length; i++) {
			archive.entry({ name: parts.slice(0, i).join('/'), type: 'directory', mode: 0o755 });
		}
		const dir = parts.join('/');
		const owner = known ? { uid, gid: 0 } : {};
		archive.entry({ name: `${dir}/tls.key`, mode: known ? 0o600 : 0o644, ...owner }, issued.key);
		archive.entry({ name: `${dir}/tls.crt`, mode: 0o644 }, issued.cert);
		archive.finalize();
		await this.runtime.putArchive(container, '/', archive as unknown as NodeJS.ReadableStream);
	}
}
