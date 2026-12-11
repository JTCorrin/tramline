import { scryptSync } from 'node:crypto';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	authorize,
	createGate,
	GateConfigFile,
	SignIns,
	signIn,
	type GateConfig
} from './registry-gate';

// the control plane's hash of a node's password (REGISTRY_SCRYPT, salted with the node)
const hashOf = (password: string, salt: string) =>
	scryptSync(password, salt, 32, { N: 16_384, r: 8, p: 1 }).toString('hex');
const basic = (user: string, password: string) =>
	`Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

const DIGEST = `sha256:${'a'.repeat(64)}`;

function config(overrides: Partial<GateConfig> = {}): GateConfig {
	return {
		upstream: 'http://registry:5000',
		readOnly: false,
		grants: [
			{
				username: 'node_builder',
				passwordScrypt: hashOf('builder-password', 'node_builder'),
				push: [{ repository: 'tramline/svc_1', tag: 'dep_1' }]
			},
			{
				username: 'node_runner',
				passwordScrypt: hashOf('runner-password', 'node_runner'),
				push: []
			}
		],
		...overrides
	};
}

const builder = basic('node_builder', 'builder-password');
const runner = basic('node_runner', 'runner-password');

/** `authorize` for a request with these credentials, signed in as the gate does. */
const check = async (c: GateConfig, method: string, url: string, auth: string | undefined) =>
	authorize(c, method, url, await signIn(c, auth));

describe('registry gate', () => {
	it('lets each node in with its own password only', async () => {
		const c = config();
		expect((await signIn(c, builder))?.username).toBe('node_builder');
		expect((await signIn(c, runner))?.username).toBe('node_runner');
		// a node's password under another node's name, a wrong one, none at all
		expect(await signIn(c, basic('node_runner', 'builder-password'))).toBeNull();
		expect(await signIn(c, basic('node_builder', 'nope'))).toBeNull();
		expect(await signIn(c, undefined)).toBeNull();
		expect(await signIn(c, 'Bearer abc')).toBeNull();
		expect(await check(c, 'GET', '/v2/', undefined)).toMatchObject({
			allow: false,
			status: 401,
			headers: { 'www-authenticate': 'Basic realm="Tramline registry"' }
		});
	});

	it('remembers credentials that signed in, while their grant stays the same', async () => {
		const signIns = new SignIns();
		const c = config();
		expect((await signIns.check(c, builder))?.username).toBe('node_builder');
		// a new password for the node: the old one no longer signs in
		const changed = config({
			grants: [{ ...c.grants[0]!, passwordScrypt: hashOf('new-password', 'node_builder') }]
		});
		expect(await signIns.check(changed, builder)).toBeNull();
		expect(await signIns.check(c, basic('node_builder', 'nope'))).toBeNull();
	});

	it('lets any node pull the install’s images, and nothing else', async () => {
		const c = config();
		expect(await check(c, 'GET', '/v2/', runner)).toMatchObject({ allow: true });
		for (const url of [
			`/v2/tramline/svc_1/manifests/${DIGEST}`,
			`/v2/tramline/svc_2/blobs/${DIGEST}`,
			'/v2/tramline/svc_2/tags/list'
		]) {
			expect(await check(c, 'GET', url, runner)).toMatchObject({ allow: true, path: url });
			expect(await check(c, 'HEAD', url, runner)).toMatchObject({ allow: true });
		}
		expect(await check(c, 'GET', '/v2/_catalog', runner)).toMatchObject({ status: 403 });
		expect(await check(c, 'GET', `/v2/library/redis/manifests/${DIGEST}`, runner)).toMatchObject({
			status: 403
		});
		expect(await check(c, 'GET', '/metrics', runner)).toMatchObject({ status: 403 });
	});

	it('lets a node push only to the builds it runs, and tag only those', async () => {
		const c = config();
		const upload = '/v2/tramline/svc_1/blobs/uploads/';
		expect(await check(c, 'POST', upload, builder)).toMatchObject({ allow: true });
		expect(await check(c, 'PATCH', `${upload}uuid-1?_state=x`, builder)).toMatchObject({
			allow: true
		});
		expect(await check(c, 'PUT', `${upload}uuid-1?digest=${DIGEST}`, builder)).toMatchObject({
			allow: true
		});
		expect(await check(c, 'PUT', '/v2/tramline/svc_1/manifests/dep_1', builder)).toMatchObject({
			allow: true
		});
		expect(await check(c, 'PUT', `/v2/tramline/svc_1/manifests/${DIGEST}`, builder)).toMatchObject({
			allow: true
		});
		// another build's tag, another service, a node building nothing
		expect(await check(c, 'PUT', '/v2/tramline/svc_1/manifests/dep_0', builder)).toMatchObject({
			status: 403
		});
		expect(await check(c, 'POST', '/v2/tramline/svc_2/blobs/uploads/', builder)).toMatchObject({
			status: 403
		});
		expect(await check(c, 'POST', upload, runner)).toMatchObject({ status: 403 });
	});

	it('deletes nothing: clean-ups happen on the registry’s disk', async () => {
		const c = config();
		expect(
			await check(c, 'DELETE', `/v2/tramline/svc_1/manifests/${DIGEST}`, builder)
		).toMatchObject({ status: 403 });
		expect(await check(c, 'DELETE', `/v2/tramline/svc_1/blobs/${DIGEST}`, builder)).toMatchObject({
			status: 403
		});
		// cancelling its own upload is fine
		expect(
			await check(c, 'DELETE', '/v2/tramline/svc_1/blobs/uploads/uuid-1', builder)
		).toMatchObject({ allow: true });
	});

	it('holds pushes off while read-only, and keeps mounts to the install’s images', async () => {
		const c = config({ readOnly: true });
		expect(await check(c, 'POST', '/v2/tramline/svc_1/blobs/uploads/', builder)).toMatchObject({
			status: 503,
			code: 'UNAVAILABLE'
		});
		expect(await check(c, 'GET', `/v2/tramline/svc_1/blobs/${DIGEST}`, runner)).toMatchObject({
			allow: true
		});

		const open = config();
		const own = `/v2/tramline/svc_1/blobs/uploads/?mount=${DIGEST}&from=tramline/svc_2`;
		expect(await check(open, 'POST', own, builder)).toMatchObject({ allow: true, path: own });
		expect(
			await check(
				open,
				'POST',
				`/v2/tramline/svc_1/blobs/uploads/?mount=${DIGEST}&from=library/redis`,
				builder
			)
		).toMatchObject({ allow: true, path: '/v2/tramline/svc_1/blobs/uploads/' });
	});
});

describe('registry gate server', () => {
	const servers: http.Server[] = [];
	afterEach(() => {
		for (const s of servers.splice(0)) s.close();
	});
	const listen = async (server: http.Server) => {
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		return (server.address() as AddressInfo).port;
	};

	it('streams what it allows to the registry, without the credentials', async () => {
		const seen: { method?: string; url?: string; auth?: string; body: string }[] = [];
		const registry = http.createServer((req, res) => {
			let body = '';
			req.on('data', (chunk) => (body += chunk));
			req.on('end', () => {
				seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
				res.writeHead(202, { location: '/v2/tramline/svc_1/blobs/uploads/uuid-1' });
				res.end();
			});
		});
		const upstream = await listen(registry);
		const gate = createGate(() => config({ upstream: `http://127.0.0.1:${upstream}` }));
		const port = await listen(gate);

		const pushed = await fetch(`http://127.0.0.1:${port}/v2/tramline/svc_1/blobs/uploads/`, {
			method: 'POST',
			headers: { authorization: builder },
			body: 'layer'
		});
		expect(pushed.status).toBe(202);
		expect(pushed.headers.get('location')).toBe('/v2/tramline/svc_1/blobs/uploads/uuid-1');
		expect(seen).toEqual([
			{ method: 'POST', url: '/v2/tramline/svc_1/blobs/uploads/', auth: undefined, body: 'layer' }
		]);

		const refused = await fetch(`http://127.0.0.1:${port}/v2/tramline/svc_1/blobs/uploads/`, {
			method: 'POST',
			headers: { authorization: runner },
			body: 'layer'
		});
		expect(refused.status).toBe(403);
		expect(refused.headers.get('docker-distribution-api-version')).toBe('registry/2.0');
		expect(await refused.json()).toMatchObject({ errors: [{ code: 'DENIED' }] });
		expect(seen).toHaveLength(1);
	});

	it('says so when the registry is down, or it has no config yet', async () => {
		const gate = createGate(
			() => config({ upstream: 'http://127.0.0.1:1' }),
			() => {}
		);
		const port = await listen(gate);
		const down = await fetch(`http://127.0.0.1:${port}/v2/`, {
			headers: { authorization: runner }
		});
		expect(down.status).toBe(502);

		const starting = await listen(createGate(() => null));
		expect((await fetch(`http://127.0.0.1:${starting}/v2/`)).status).toBe(503);
	});

	it('reads its config again when the agent rewrites it', async () => {
		const file = path.join(mkdtempSync(path.join(tmpdir(), 'gate-')), 'gate.json');
		const holder = new GateConfigFile(file);
		expect(holder.get()).toBeNull();
		writeFileSync(file, JSON.stringify(config()));
		expect(holder.get()?.readOnly).toBe(false);
		writeFileSync(file, JSON.stringify(config({ readOnly: true })));
		// a different modification time is what tells it to read again
		const later = new Date(Date.now() + 5000);
		utimesSync(file, later, later);
		expect(holder.get()?.readOnly).toBe(true);
		writeFileSync(file, '{ half');
		utimesSync(file, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
		expect(holder.get()?.readOnly).toBe(true);
	});
});
