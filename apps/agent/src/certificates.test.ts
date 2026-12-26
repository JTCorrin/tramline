import { DesiredState } from '@tramline/contracts';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { extract } from 'tar-stream';
import { describe, expect, it, vi } from 'vitest';
import { caddyConfig } from './caddy';
import { Certificates, MISSING_CHECK_MS, RENEWED_CHECK_MS, parseIssued } from './certificates';
import { FakeRuntime } from './testing';
import { selfSignedCertificate } from './tls';

const HOST = 'mail.example.com';
const DAY = 86_400_000;
const INGRESS = 'tramline-ingress-node_1';

const state = (certificates?: { host: string; containers: string[] }[]) =>
	DesiredState.parse({
		revision: 'r1',
		networks: ['net'],
		containers: [],
		builds: [],
		ingress: { httpPort: 80, tls: true, routes: [] },
		...(certificates ? { certificates } : {})
	});

/** As the ingress prints them: each certificate with its key, then a line between. */
const printed = (...issued: { cert: string; key: string }[]) =>
	issued.map(({ cert, key }) => `${cert}${key}\n=====tramline=====\n`).join('');

async function unpack(archive: Buffer) {
	const files = new Map<string, { content: string; mode?: number; uid?: number }>();
	const tar = extract();
	Readable.from([archive]).pipe(tar);
	for await (const entry of tar) {
		const chunks: Buffer[] = [];
		for await (const chunk of entry) chunks.push(chunk as Buffer);
		if (entry.header.type === 'file') {
			const { name, mode, uid } = entry.header;
			files.set(name, { content: Buffer.concat(chunks).toString(), mode, uid });
		}
	}
	return files;
}

async function setup() {
	const runtime = new FakeRuntime();
	const stateDir = mkdtempSync(path.join(tmpdir(), 'tramline-certs-'));
	const start = async (...names: string[]) => {
		for (const name of names) {
			await runtime.run({
				name,
				image: 'x',
				env: {},
				network: 'net',
				aliases: [],
				labels: {},
				restart: { name: 'always', maxRetries: 0 },
				security: { capabilities: [], pidsLimit: 1, memoryMb: null, readOnlyRootFilesystem: false }
			});
		}
	};
	await start(INGRESS, 'mail-0');
	let now = Date.now();
	const log: string[] = [];
	const make = () => {
		const certificates = new Certificates(runtime, {
			stateDir,
			ingress: () => INGRESS,
			now: () => now,
			log: (line) => log.push(line)
		});
		return {
			report: certificates.report.bind(certificates),
			/** One pass that doesn't wait for its hand-outs, as the agent's don't. */
			pass: certificates.sync.bind(certificates),
			async sync(...args: Parameters<Certificates['sync']>) {
				await certificates.sync(...args);
				await certificates.settled();
			}
		};
	};
	const given = async (name: string) => {
		const archive = runtime.archives.get(`${name}:/`);
		return archive ? await unpack(archive) : null;
	};
	return {
		runtime,
		stateDir,
		start,
		make,
		given,
		log,
		later: (ms: number) => (now += ms),
		asked: () => runtime.calls.filter((c) => c === `exec ${INGRESS} ${HOST}`).length
	};
}

describe('certificates for services', () => {
	it('waits for the ingress to get one, then gives it to the container with its key', async () => {
		const t = await setup();
		const certificates = t.make();
		const desired = state([{ host: HOST, containers: ['mail-0'] }]);
		await certificates.sync(desired, await t.runtime.list());
		expect(await t.given('mail-0')).toBeNull();
		expect(certificates.report(desired)).toEqual([{ host: HOST, expiresAt: null }]);

		const issued = selfSignedCertificate([HOST]);
		t.runtime.execOutput.set(HOST, printed(issued));
		t.runtime.users.set('mail-0', 33);
		// not asked again at once
		await certificates.sync(desired, await t.runtime.list());
		expect(t.asked()).toBe(1);
		t.later(MISSING_CHECK_MS);
		await certificates.sync(desired, await t.runtime.list());

		const files = (await t.given('mail-0'))!;
		expect(files.get('etc/tramline/certificate/tls.crt')).toMatchObject({
			content: issued.cert,
			mode: 0o644
		});
		// only the user it runs as can read the key
		expect(files.get('etc/tramline/certificate/tls.key')).toMatchObject({
			content: issued.key,
			mode: 0o600,
			uid: 33
		});
		expect(certificates.report(desired)[0]!.expiresAt).toMatch(/^20\d\d-/);
		expect(t.log).toEqual([`gave mail-0 the certificate for ${HOST}`]);
	});

	it('gives it once, then again when it is renewed or the container is a new one', async () => {
		const t = await setup();
		const certificates = t.make();
		const desired = state([{ host: HOST, containers: ['mail-0'] }]);
		const first = selfSignedCertificate([HOST], new Date(Date.now() - 60 * DAY));
		t.runtime.execOutput.set(HOST, printed(first));
		await certificates.sync(desired, await t.runtime.list());
		await certificates.sync(desired, await t.runtime.list());
		expect(t.log).toHaveLength(1);

		// another authority's older one is still there next to the new one
		const second = selfSignedCertificate([HOST]);
		t.runtime.execOutput.set(HOST, printed(second, first));
		t.later(RENEWED_CHECK_MS);
		await certificates.sync(desired, await t.runtime.list());
		expect((await t.given('mail-0'))!.get('etc/tramline/certificate/tls.crt')!.content).toBe(
			second.cert
		);
		expect(t.log).toHaveLength(2);

		t.runtime.containers.get('mail-0')!.startedAt = '2030-01-01T00:00:00.000Z';
		await certificates.sync(desired, await t.runtime.list());
		expect(t.log).toHaveLength(3);
	});

	it('keeps a private copy, for when the ingress has been replaced and has none', async () => {
		const t = await setup();
		const desired = state([{ host: HOST, containers: ['mail-0'] }]);
		const issued = selfSignedCertificate([HOST]);
		t.runtime.execOutput.set(HOST, printed(issued));
		await t.make().sync(desired, await t.runtime.list());
		const file = path.join(t.stateDir, 'certificates', `${HOST}.pem`);
		expect(readFileSync(file, 'utf8')).toBe(issued.cert + issued.key);
		expect(statSync(file).mode & 0o777).toBe(0o600);

		t.runtime.execOutput.delete(HOST);
		t.runtime.archives.clear();
		await t.runtime.remove(INGRESS);
		await t.make().sync(desired, await t.runtime.list());
		expect((await t.given('mail-0'))!.get('etc/tramline/certificate/tls.key')!.content).toBe(
			issued.key
		);
	});

	it('only gives it to the containers it is for, and forgets domains no longer wanted', async () => {
		const t = await setup();
		await t.start('other-0');
		const certificates = t.make();
		t.runtime.execOutput.set(HOST, printed(selfSignedCertificate([HOST])));
		await certificates.sync(
			state([{ host: HOST, containers: ['mail-0', 'not-started'] }]),
			await t.runtime.list()
		);
		expect(await t.given('mail-0')).not.toBeNull();
		expect(await t.given('other-0')).toBeNull();
		await certificates.sync(state(), await t.runtime.list());
		expect(certificates.report(state())).toEqual([]);
		expect(t.asked()).toBe(1);
	});

	it('deletes what it kept once nobody wants it, also what an earlier run left', async () => {
		const t = await setup();
		const kept = () => readdirSync(path.join(t.stateDir, 'certificates'));
		t.runtime.execOutput.set(HOST, printed(selfSignedCertificate([HOST])));
		const wanted = state([{ host: HOST, containers: ['mail-0'] }]);
		const certificates = t.make();
		await certificates.sync(wanted, await t.runtime.list());
		expect(kept()).toEqual([`${HOST}.pem`]);
		await certificates.sync(state(), await t.runtime.list());
		expect(kept()).toEqual([]);

		await t.make().sync(wanted, await t.runtime.list());
		expect(kept()).toHaveLength(1);
		await t.make().sync(state(), await t.runtime.list());
		expect(kept()).toEqual([]);
	});

	it('is never held up by a container that does not answer, nor asks it twice', async () => {
		const t = await setup();
		await t.start('mail-1');
		t.runtime.execOutput.set(HOST, printed(selfSignedCertificate([HOST])));
		let asked = 0;
		t.runtime.user = async (container) => {
			if (container !== 'mail-0') return 0;
			asked++;
			return new Promise<never>(() => {});
		};
		const certificates = t.make();
		const desired = state([{ host: HOST, containers: ['mail-0', 'mail-1'] }]);
		await certificates.pass(desired, await t.runtime.list());
		await vi.waitFor(async () => expect(await t.given('mail-1')).not.toBeNull());
		await certificates.pass(desired, await t.runtime.list());
		expect(asked).toBe(1);
		// a restart is a new start for it
		const restarted = (await t.runtime.list()).map((c) => ({ ...c, startedAt: 'later' }));
		await certificates.pass(desired, restarted);
		expect(asked).toBe(2);
		// nothing of the container's own image ever runs
		expect(t.runtime.calls.filter((c) => c.startsWith('exec mail'))).toEqual([]);
	});

	it('carries on when a container refuses the files, and tries it again', async () => {
		const t = await setup();
		await t.start('mail-1');
		const certificates = t.make();
		t.runtime.execOutput.set(HOST, printed(selfSignedCertificate([HOST])));
		const put = t.runtime.putArchive.bind(t.runtime);
		t.runtime.putArchive = async (container, ...rest) => {
			if (container === 'mail-0') throw new Error('rootfs is marked read-only');
			return put(container, ...rest);
		};
		const desired = state([{ host: HOST, containers: ['mail-0', 'mail-1'] }]);
		await certificates.sync(desired, await t.runtime.list());
		expect(await t.given('mail-1')).not.toBeNull();
		expect(t.log[0]).toContain('rootfs is marked read-only');
		t.runtime.putArchive = put;
		await certificates.sync(desired, await t.runtime.list());
		expect(await t.given('mail-0')).not.toBeNull();
	});

	it('lets any user in the container read the key when Docker cannot say who runs it', async () => {
		const t = await setup();
		t.runtime.execOutput.set(HOST, printed(selfSignedCertificate([HOST])));
		await t.make().sync(state([{ host: HOST, containers: ['mail-0'] }]), await t.runtime.list());
		expect((await t.given('mail-0'))!.get('etc/tramline/certificate/tls.key')!.mode).toBe(0o644);
	});
});

describe('reading a certificate', () => {
	const issued = selfSignedCertificate([HOST]);
	it('takes the whole chain', () => {
		const authority = selfSignedCertificate(['ca.example.com']);
		const parsed = parseIssued(HOST, `${issued.cert}${authority.cert}${issued.key}`)!;
		expect(parsed.cert).toBe(`${issued.cert}${authority.cert}`);
	});
	it('refuses one for another domain, with another key, or cut short', () => {
		expect(parseIssued('www.example.com', issued.cert + issued.key)).toBeNull();
		expect(parseIssued(HOST, issued.cert + selfSignedCertificate([HOST]).key)).toBeNull();
		expect(parseIssued(HOST, issued.cert)).toBeNull();
		expect(parseIssued(HOST, issued.cert.replace(/[A-Z]/g, 'x') + issued.key)).toBeNull();
	});
});

describe('the ingress', () => {
	it('gets certificates for the domains, routed or not, even where it serves no HTTPS itself', () => {
		for (const tls of [true, false]) {
			const config = caddyConfig({ httpPort: 80, tls, routes: [] }, [HOST]);
			expect(config.apps.tls).toEqual({ certificates: { automate: [HOST] } });
		}
		expect(caddyConfig({ httpPort: 80, tls: true, routes: [] }).apps).not.toHaveProperty('tls');
	});
});
