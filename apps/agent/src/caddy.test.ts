import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { caddyConfig, GATE_COOKIE, GATE_OPEN_PATH } from './caddy';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

type Handler = Record<string, unknown> & { handler: string };
type CaddyRoute = { match?: Record<string, unknown>[]; handle: Handler[]; terminal?: boolean };

function serverRoutes(gate?: { keys: string[]; signIn: string | null }, tls = true) {
	const config = caddyConfig({
		httpPort: 80,
		tls,
		routes: [
			{ host: 'app.example.com', upstreams: ['dep-1:3000'], network: 'net' },
			{
				host: 'studio-abc123.example.com',
				upstreams: ['dep-2:3000'],
				network: 'net',
				...(gate ? { gate } : {})
			}
		]
	}) as { apps: { http: { servers: { tramline: { routes: CaddyRoute[] } } } } };
	return config.apps.http.servers.tramline.routes;
}

/** The private route's subroute: its pages, the way in, and the 401. */
function gatedRoutes(gate: { keys: string[]; signIn: string | null }) {
	const route = serverRoutes(gate)[1]!;
	const subroute = route.handle.find((h) => h.handler === 'subroute') as unknown as {
		routes: CaddyRoute[];
	};
	return subroute.routes;
}

/** The page's one inline script, between the tags the agent writes. */
const scriptOf = (body: string) =>
	body.slice(body.indexOf('<script>') + '<script>'.length, body.lastIndexOf('</script>'));
const hashOf = (script: string) => createHash('sha256').update(script).digest('base64');

/** Runs a page's script against a pretend browser; returns what it did. */
function runScript(
	script: string,
	{ hash = '', cookie = '', protocol = 'https:', checks = '0', waits = '0' } = {}
) {
	const did = {
		cookie: null as string | null,
		replacedWith: null as string | null,
		historyUrl: null as string | null,
		reloads: 0,
		text: null as string | null,
		storage: { 'tramline-checks': checks, 'tramline-waits': waits } as Record<string, string>
	};
	const document = {
		get cookie() {
			return cookie;
		},
		set cookie(value: string) {
			did.cookie = value;
		},
		getElementById: () => ({
			set textContent(value: string) {
				did.text = value;
			}
		})
	};
	const location = {
		hash,
		pathname: GATE_OPEN_PATH,
		protocol,
		replace: (url: string) => (did.replacedWith = url),
		reload: () => did.reloads++
	};
	const history = {
		replaceState: (_s: unknown, _t: string, url: string) => (did.historyUrl = url)
	};
	const sessionStorage = {
		getItem: (k: string) => did.storage[k] ?? null,
		setItem: (k: string, v: string) => (did.storage[k] = v),
		removeItem: (k: string) => delete did.storage[k]
	};
	const setTimeout = (fn: () => void) => fn();
	new Function('document', 'location', 'history', 'sessionStorage', 'setTimeout', script)(
		document,
		location,
		history,
		sessionStorage,
		setTimeout
	);
	return did;
}

describe('a private route', () => {
	it('leaves public routes as they were', () => {
		const [publicRoute] = serverRoutes({ keys: [KEY_A], signIn: null });
		expect(publicRoute!.handle.map((h) => h.handler)).toEqual(['headers', 'reverse_proxy']);
	});

	it('serves its own pages, then the service only for a request with a key', () => {
		const routes = gatedRoutes({ keys: [KEY_A, KEY_B], signIn: 'http://192.0.2.10:3000' });
		expect(routes.map((r) => r.handle[0]!.handler)).toEqual([
			'static_response',
			'reverse_proxy',
			'static_response'
		]);
		expect(routes[0]!.match).toEqual([{ path: [GATE_OPEN_PATH] }]);
		expect(routes[1]!.handle[0]).toMatchObject({ upstreams: [{ dial: 'dep-2:3000' }] });
		// the last one catches everything else: a 401, never the service
		expect(routes[2]!.match).toBeUndefined();
		expect(routes[2]!.handle[0]).toMatchObject({ status_code: 401 });
		// HSTS still comes first
		expect(serverRoutes({ keys: [], signIn: null })[1]!.handle[0]!.handler).toBe('headers');
	});

	it('lets in exactly the cookies with one of its keys', () => {
		const routes = gatedRoutes({ keys: [KEY_A, KEY_B], signIn: null });
		const { Cookie } = (routes[1]!.match![0] as { header_regexp: { Cookie: { pattern: string } } })
			.header_regexp;
		// RE2 (Caddy's) and JavaScript agree on this pattern
		const pattern = new RegExp(Cookie.pattern);
		const allowed = [
			`${GATE_COOKIE}=${KEY_A}`,
			`theme=dark; ${GATE_COOKIE}=${KEY_B}`,
			`${GATE_COOKIE}=${KEY_A}; other=1`,
			`a=1;${GATE_COOKIE}=${KEY_B};b=2`
		];
		const refused = [
			'',
			`${GATE_COOKIE}=${'c'.repeat(64)}`,
			// a longer value that merely starts with a key
			`${GATE_COOKIE}=${KEY_A}0`,
			// another cookie whose name ends the same way
			`x${GATE_COOKIE}=${KEY_A}`,
			`${GATE_COOKIE}=${KEY_A.slice(1)}`,
			`other=${KEY_A}`
		];
		for (const cookie of allowed) expect(pattern.test(cookie), cookie).toBe(true);
		for (const cookie of refused) expect(pattern.test(cookie), cookie).toBe(false);
	});

	it('turns everyone away while nobody has a key', () => {
		const routes = gatedRoutes({ keys: [], signIn: null });
		expect(routes.map((r) => r.handle[0]!.handler)).toEqual(['static_response', 'static_response']);
		expect(JSON.stringify(routes)).not.toContain('reverse_proxy');
	});

	it('allows its pages’ own scripts and nothing else', () => {
		for (const route of [
			gatedRoutes({ keys: [KEY_A], signIn: null })[0]!,
			gatedRoutes({ keys: [], signIn: null })[1]!
		]) {
			const response = route.handle[0] as unknown as {
				headers: Record<string, string[]>;
				body: string;
			};
			const csp = response.headers['Content-Security-Policy']![0]!;
			expect(csp).toContain(`script-src 'sha256-${hashOf(scriptOf(response.body))}'`);
			expect(csp).toContain("default-src 'none'");
			expect(response.headers).toMatchObject({
				'Cache-Control': ['no-store'],
				'Referrer-Policy': ['no-referrer']
			});
		}
	});

	it('links to Tramline from the 401, escaped', () => {
		const denied = gatedRoutes({ keys: [], signIn: 'https://tramline.example/?a=1&b="x"' })[1]!;
		const body = (denied.handle[0] as unknown as { body: string }).body;
		expect(body).toContain('href="https://tramline.example/?a=1&amp;b=&quot;x&quot;"');
		const plain = gatedRoutes({ keys: [], signIn: null })[1]!;
		expect((plain.handle[0] as unknown as { body: string }).body).not.toContain('href=');
	});
});

describe('an address this node doesn’t serve yet', () => {
	const catchAll = () => {
		const routes = serverRoutes();
		return routes.slice(-2);
	};

	it('answers Open with a page that looks again, and anything else with a plain 404', () => {
		const [wait, notFound] = catchAll();
		expect(wait!.match).toEqual([{ path: [GATE_OPEN_PATH] }]);
		const response = wait!.handle[0] as unknown as {
			status_code: number;
			headers: Record<string, string[]>;
			body: string;
		};
		expect(response.status_code).toBe(404);
		expect(response.headers['Content-Security-Policy']![0]).toContain(
			`'sha256-${hashOf(scriptOf(response.body))}'`
		);
		expect(notFound!.match).toEqual([]);
		expect(notFound!.handle[0]).toMatchObject({ status_code: 404 });
	});

	it('looks again for half a minute, then says to open it again', () => {
		const [wait] = catchAll();
		const script = scriptOf((wait!.handle[0] as unknown as { body: string }).body);
		const first = runScript(script);
		expect(first.reloads).toBe(1);
		expect(first.storage['tramline-waits']).toBe('1');
		expect(runScript(script, { waits: '29' }).reloads).toBe(1);
		const gaveUp = runScript(script, { waits: '30' });
		expect(gaveUp.reloads).toBe(0);
		expect(gaveUp.text).toBe('This address isn’t ready. Open it again from Tramline.');
		// so a later Open waits afresh
		expect(gaveUp.storage['tramline-waits']).toBeUndefined();
	});
});

describe("a private route's pages", () => {
	const openScript = scriptOf(
		(gatedRoutes({ keys: [], signIn: null })[0]!.handle[0] as unknown as { body: string }).body
	);
	const deniedScript = scriptOf(
		(gatedRoutes({ keys: [], signIn: null })[1]!.handle[0] as unknown as { body: string }).body
	);

	it('keeps the key from the fragment as a cookie, and drops it from the address', () => {
		const did = runScript(openScript, { hash: `#${KEY_A}`, checks: '3' });
		expect(did.cookie).toBe(`${GATE_COOKIE}=${KEY_A}; Path=/; Max-Age=43200; SameSite=Lax; Secure`);
		expect(did.historyUrl).toBe(GATE_OPEN_PATH);
		expect(did.replacedWith).toBe('/');
		// a new key gets its own checks and waits
		expect(did.storage['tramline-checks']).toBeUndefined();
		expect(did.storage['tramline-waits']).toBeUndefined();
		// a plain-HTTP address (a local install) can't have a Secure cookie
		expect(runScript(openScript, { hash: `#${KEY_A}`, protocol: 'http:' }).cookie).not.toContain(
			'Secure'
		);
	});

	it('sets nothing from a fragment that isn’t a key', () => {
		for (const hash of [
			'',
			'#',
			'#abc',
			`#${KEY_A};Domain=example.com`,
			`#${KEY_A.toUpperCase()}`
		]) {
			const did = runScript(openScript, { hash });
			expect(did.cookie, hash).toBeNull();
			expect(did.replacedWith).toBe('/');
		}
	});

	it('looks again a few times for someone with a key, then stops', () => {
		const checking = runScript(deniedScript, { cookie: `${GATE_COOKIE}=${KEY_A}`, checks: '4' });
		expect(checking.reloads).toBe(1);
		expect(checking.text).toBe('Checking your access…');
		expect(checking.storage['tramline-checks']).toBe('5');
		expect(
			runScript(deniedScript, { cookie: `${GATE_COOKIE}=${KEY_A}`, checks: '5' }).reloads
		).toBe(0);
		expect(runScript(deniedScript, { cookie: 'other=1' }).reloads).toBe(0);
	});
});

describe('checks for certificates made on another node', () => {
	const challenges = [{ host: 'mail.example.com', dial: 'n1.mesh.tramline.internal:20001' }];
	const check = {
		match: [{ host: ['mail.example.com'], path: ['/.well-known/acme-challenge/*'] }],
		handle: [
			{ handler: 'reverse_proxy', upstreams: [{ dial: 'n1.mesh.tramline.internal:20001' }] }
		],
		terminal: true
	};
	const servers = (tls: boolean, some = challenges) =>
		caddyConfig({ httpPort: 80, tls, routes: [], challenges: some }).apps.http.servers as Record<
			string,
			{ listen: string[]; routes: unknown[] }
		>;

	it('are passed on over plain HTTP, and nothing else is', () => {
		expect(servers(true).challenges).toEqual({ listen: [':80'], routes: [check] });
		expect(JSON.stringify(servers(true).tramline)).not.toContain('mail.example.com');
	});

	it('share the one server of an install without HTTPS', () => {
		expect(servers(false).tramline!.routes[0]).toEqual(check);
		expect(servers(false)).not.toHaveProperty('challenges');
		expect(servers(true, [])).not.toHaveProperty('challenges');
	});
});
