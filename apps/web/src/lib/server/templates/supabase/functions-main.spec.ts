import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'a-test-jwt-secret-that-is-long-enough-for-hs256';

function jwt(claims: Record<string, unknown>, secret = SECRET, alg = 'HS256') {
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	const body = `${part({ alg, typ: 'JWT' })}.${part(claims)}`;
	return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/** Loads the router as the edge-runtime would, with these variables and functions on disk. */
async function router(env: Record<string, string>, functions: Record<string, string[]>) {
	let handler: ((req: Request) => Promise<Response>) | undefined;
	const created: {
		servicePath: string;
		importMapPath: string | null;
		env: Record<string, string>;
	}[] = [];
	vi.stubGlobal('Deno', {
		env: { get: (key: string) => env[key], toObject: () => ({ ...env }) },
		stat: async (path: string) => {
			const [, , , , name, file] = path.split('/');
			if (name && name in functions && (!file || functions[name]!.includes(file))) {
				return { isDirectory: !file };
			}
			throw new Error(`NotFound: ${path}`);
		},
		serve: (h: typeof handler) => {
			handler = h;
		}
	});
	vi.stubGlobal('EdgeRuntime', {
		userWorkers: {
			create: async (options: {
				servicePath: string;
				importMapPath: string | null;
				envVars: string[][];
			}) => {
				created.push({
					servicePath: options.servicePath,
					importMapPath: options.importMapPath,
					env: Object.fromEntries(options.envVars)
				});
				if (options.servicePath.endsWith('/broken')) throw new Error('boot error: bad import');
				return { fetch: async () => Response.json({ ran: options.servicePath }) };
			}
		}
	});
	vi.resetModules();
	await import('./functions-main');
	const call = (path: string, init: RequestInit = {}) =>
		handler!(new Request(`http://functions:9000${path}`, init));
	return { call, created };
}

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
const now = () => Math.floor(Date.now() / 1000);

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("the Supabase template's Edge Functions router", () => {
	const env = {
		JWT_SECRET: SECRET,
		VERIFY_JWT: 'true',
		FUNCTIONS_WITHOUT_JWT: 'stripe-hook, other'
	};
	const functions = { hello: [], 'stripe-hook': [], withmap: ['deno.json'], broken: [] };

	it('runs a function for a caller with a key this stack signed', async () => {
		const { call, created } = await router(env, functions);
		const anon = jwt({ role: 'anon', iat: now(), exp: now() + 3600 });
		const res = await call('/hello/x?y=1', bearer(anon));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ran: '/home/deno/functions/hello' });
		expect(created[0]).toMatchObject({ importMapPath: null });
		// a function sees the environment, and its own name
		expect(created[0]!.env).toMatchObject({ JWT_SECRET: SECRET, SUPABASE_FUNCTION_SLUG: 'hello' });
	});

	it('turns away callers without a valid key', async () => {
		const { call, created } = await router(env, functions);
		const cases: [RequestInit, string][] = [
			[{}, 'Missing authorization header: send Bearer <anon key or user JWT>'],
			[
				{ headers: { authorization: 'Basic abc' } },
				'Missing authorization header: send Bearer <anon key or user JWT>'
			],
			[bearer('not-a-jwt'), 'Invalid JWT'],
			[bearer(jwt({ role: 'anon' }, 'some-other-secret')), 'Invalid JWT'],
			[bearer(jwt({ role: 'anon' }, SECRET, 'HS512')), 'Unsupported JWT algorithm HS512'],
			[bearer(jwt({ role: 'anon', exp: now() - 10 })), 'JWT expired'],
			[bearer(jwt({ role: 'anon', nbf: now() + 600 })), 'JWT not active yet'],
			[bearer('e30.e30.!!!'), 'Invalid JWT'],
			// signed, but the signature isn't base64url
			[bearer(jwt({ role: 'anon' }).replace(/\.[^.]+$/, '.!!!')), 'Invalid JWT']
		];
		for (const [init, msg] of cases) {
			const res = await call('/hello', init);
			expect(res.status, msg).toBe(401);
			expect(await res.json()).toEqual({ msg });
			// readable from a browser
			expect(res.headers.get('access-control-allow-origin')).toBe('*');
		}
		expect(created).toEqual([]);
	});

	it('lets anyone call the functions listed without a key, and preflights through', async () => {
		const { call } = await router(env, functions);
		expect((await call('/stripe-hook', { method: 'POST' })).status).toBe(200);
		expect((await call('/hello', { method: 'OPTIONS' })).status).toBe(200);
	});

	it('checks no key when VERIFY_JWT is false', async () => {
		const { call } = await router({ ...env, VERIFY_JWT: 'false' }, functions);
		expect((await call('/hello')).status).toBe(200);
	});

	it("turns away every key when there's no secret to check them with", async () => {
		const { call } = await router({ VERIFY_JWT: 'true' }, functions);
		const res = await call('/hello', bearer(jwt({ role: 'anon' })));
		expect(res.status).toBe(401);
	});

	it('answers its health check, and says when a function is missing', async () => {
		const { call } = await router(env, functions);
		const key = bearer(jwt({ role: 'anon' }));
		expect(await (await call('/_health')).json()).toEqual({ status: 'ok' });
		expect((await call('/', key)).status).toBe(400);
		const missing = await call('/nope', key);
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ msg: 'Function nope was not found' });
		// a name the CLI wouldn't make never reaches the disk
		expect((await call('/..%2Fmain', key)).status).toBe(404);
		expect((await call('/hello.ts', key)).status).toBe(404);
	});

	it("uses a function's deno.json as its import map, and reports a function that fails", async () => {
		const { call, created } = await router(env, functions);
		const key = bearer(jwt({ role: 'anon' }));
		expect((await call('/withmap', key)).status).toBe(200);
		expect(created.at(-1)!.importMapPath).toBe('/home/deno/functions/withmap/deno.json');
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const failed = await call('/broken', key);
		expect(failed.status).toBe(500);
		expect(await failed.json()).toEqual({
			msg: 'Function broken failed: Error: boot error: bad import'
		});
	});
});
