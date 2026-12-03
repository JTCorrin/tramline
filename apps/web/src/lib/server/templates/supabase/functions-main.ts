/**
 * The Edge Functions router for Tramline's Supabase template: the edge-runtime's
 * main service, which runs each request's function in a worker of its own.
 *
 * Kong strips /functions/v1, so `/hello/x` runs the function in
 * /home/deno/functions/hello. After Supabase's docker/volumes/functions/main
 * (supabase/supabase@a8ca6fed2c), with:
 *
 * - the key checked with WebCrypto (HS256, the stack's JWT secret) instead of
 *   jose from deno.land, so starting needs nothing from the internet;
 * - functions listed in FUNCTIONS_WITHOUT_JWT open to any caller (webhooks);
 * - a function name checked, and a missing one a 404;
 * - /_health for Tramline's health check.
 */

// globals of Supabase's edge-runtime
declare const Deno: {
	env: { get(key: string): string | undefined; toObject(): Record<string, string> };
	stat(path: string): Promise<{ isDirectory: boolean }>;
	serve(handler: (req: Request) => Promise<Response>): unknown;
};
declare const EdgeRuntime: {
	userWorkers: {
		create(options: {
			servicePath: string;
			memoryLimitMb: number;
			workerTimeoutMs: number;
			noModuleCache: boolean;
			importMapPath: string | null;
			envVars: string[][];
		}): Promise<{ fetch(req: Request): Promise<Response> }>;
	};
};

const FUNCTIONS = '/home/deno/functions';
const JWT_SECRET = Deno.env.get('JWT_SECRET') ?? '';
const VERIFY_JWT = Deno.env.get('VERIFY_JWT') !== 'false';
const WITHOUT_JWT = new Set(
	(Deno.env.get('FUNCTIONS_WITHOUT_JWT') ?? '')
		.split(',')
		.map((name) => name.trim())
		.filter(Boolean)
);
/** A function's directory name, as the Supabase CLI allows them. */
const NAME = /^[A-Za-z0-9_-]{1,100}$/;

const json = (status: number, body: Record<string, string>) =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json',
			// readable from browsers, as functions' own errors are
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
		}
	});

const encoder = new TextEncoder();
let hmac: Promise<CryptoKey> | undefined;

function base64url(part: string): Uint8Array<ArrayBuffer> {
	const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
	const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

/** Why the token isn't one this stack signed, or null when it is. */
async function jwtProblem(token: string): Promise<string | null> {
	const parts = token.split('.');
	if (parts.length !== 3 || !JWT_SECRET) return 'Invalid JWT';
	try {
		const [header, payload, signature] = parts as [string, string, string];
		const { alg } = JSON.parse(new TextDecoder().decode(base64url(header)));
		if (alg !== 'HS256') {
			return typeof alg === 'string' ? `Unsupported JWT algorithm ${alg}` : 'Invalid JWT';
		}
		hmac ??= crypto.subtle.importKey(
			'raw',
			encoder.encode(JWT_SECRET),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['verify']
		);
		const signed = await crypto.subtle.verify(
			'HMAC',
			await hmac,
			base64url(signature),
			encoder.encode(`${header}.${payload}`)
		);
		if (!signed) return 'Invalid JWT';
		const claims = JSON.parse(new TextDecoder().decode(base64url(payload)));
		const now = Date.now() / 1000;
		if (typeof claims.exp === 'number' && claims.exp < now) return 'JWT expired';
		if (typeof claims.nbf === 'number' && claims.nbf > now) return 'JWT not active yet';
		return null;
	} catch {
		return 'Invalid JWT';
	}
}

Deno.serve(async (req: Request) => {
	const name = new URL(req.url).pathname.split('/')[1] ?? '';
	if (name === '_health') return json(200, { status: 'ok' });

	if (req.method !== 'OPTIONS' && VERIFY_JWT && !WITHOUT_JWT.has(name)) {
		const [scheme, token, ...rest] = (req.headers.get('authorization') ?? '').trim().split(/\s+/);
		if (scheme?.toLowerCase() !== 'bearer' || !token || rest.length) {
			return json(401, { msg: 'Missing authorization header: send Bearer <anon key or user JWT>' });
		}
		const problem = await jwtProblem(token);
		if (problem) return json(401, { msg: problem });
	}

	if (!name) return json(400, { msg: 'Missing function name in request' });
	const servicePath = `${FUNCTIONS}/${name}`;
	const found = NAME.test(name) && (await Deno.stat(servicePath).catch(() => null));
	if (!found || !found.isDirectory) {
		return json(404, { msg: `Function ${name} was not found` });
	}

	// a function's own deno.json, as the Supabase CLI lays them out, is its import map
	const importMap = `${servicePath}/deno.json`;
	const hasImportMap = await Deno.stat(importMap).then(
		() => true,
		() => false
	);
	const env = { ...Deno.env.toObject(), SUPABASE_FUNCTION_SLUG: name };
	try {
		const worker = await EdgeRuntime.userWorkers.create({
			servicePath,
			memoryLimitMb: 256,
			workerTimeoutMs: 5 * 60 * 1000,
			noModuleCache: false,
			importMapPath: hasImportMap ? importMap : null,
			envVars: Object.entries(env)
		});
		return await worker.fetch(req);
	} catch (error) {
		console.error(`function ${name} failed`, error);
		return json(500, { msg: `Function ${name} failed: ${String(error)}` });
	}
});

export {};
