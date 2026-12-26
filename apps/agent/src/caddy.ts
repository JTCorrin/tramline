import type { DesiredState } from '@tramline/contracts';
import { createHash } from 'node:crypto';
import { TUNNEL_LOGGER } from './access';

/** One ingress per node, so several agents can share a Docker host (e.g. dev and e2e). */
export const ingressName = (nodeId: string) => `tramline-ingress-${nodeId}`;
/** By digest, so nothing else on the node can stand in for it: every tenant's traffic goes through it. */
export const INGRESS_IMAGE =
	'caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0';
/** Where the agent puts the routes inside the ingress container (the image has /etc/caddy). */
export const INGRESS_CONFIG_PATH = '/etc/caddy/tramline.json';

type Route = DesiredState['ingress']['routes'][number];

/** The cookie a private service's visitors carry their access key in. */
export const GATE_COOKIE = 'tramline_open';
/** Where Tramline's Open button sends people, with their key after `#`. */
export const GATE_OPEN_PATH = '/.tramline/open';

/**
 * Turns the key in the address's fragment (which the browser never sent) into
 * this host's cookie, drops it from the address and history, and goes in.
 */
const OPEN_SCRIPT = `var k=location.hash.slice(1);history.replaceState(null,'',location.pathname);if(/^[0-9a-f]{64}$/.test(k)){document.cookie='${GATE_COOKIE}='+k+'; Path=/; Max-Age=43200; SameSite=Lax'+(location.protocol==='https:'?'; Secure':'');try{sessionStorage.removeItem('tramline-checks');sessionStorage.removeItem('tramline-waits')}catch(e){}}location.replace('/');`;

/**
 * Without a valid key: someone who has just been given one may get here before
 * this node has it, so with a key it looks again a few times before giving up.
 */
const DENIED_SCRIPT = `var n=0;try{n=+(sessionStorage.getItem('tramline-checks')||0)}catch(e){}if(document.cookie.indexOf('${GATE_COOKIE}=')>=0&&n<5){try{sessionStorage.setItem('tramline-checks',String(n+1))}catch(e){}document.getElementById('m').textContent='Checking your access…';setTimeout(function(){location.reload()},1500)}`;

/**
 * At an address this node doesn't serve yet: a private service just given its
 * address can be opened a moment before the route gets here. Looks again (the
 * key stays in the fragment) for half a minute, then gives up.
 */
const WAIT_SCRIPT = `var n=0;try{n=+(sessionStorage.getItem('tramline-waits')||0)}catch(e){}if(n<30){try{sessionStorage.setItem('tramline-waits',String(n+1))}catch(e){}setTimeout(function(){location.reload()},1000)}else{try{sessionStorage.removeItem('tramline-waits')}catch(e){}document.getElementById('m').textContent='This address isn’t ready. Open it again from Tramline.'}`;

const scriptHash = (script: string) =>
	`'sha256-${createHash('sha256').update(script).digest('base64')}'`;

const escapeHtml = (text: string) =>
	text.replace(
		/[&<>"']/g,
		(c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
	);

const page = (title: string, body: string, script: string) =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}a{color:#8ab4f8}}</style></head><body>${body}<script>${script}</script></body></html>\n`;

/** The pages a private route serves itself: never cached, framed or referred from. */
const pageHeaders = (script: string) => ({
	'Content-Type': ['text/html; charset=utf-8'],
	'Cache-Control': ['no-store'],
	'Referrer-Policy': ['no-referrer'],
	'X-Frame-Options': ['DENY'],
	'Content-Security-Policy': [
		`default-src 'none'; script-src ${scriptHash(script)}; style-src 'unsafe-inline'; frame-ancestors 'none'`
	]
});

/**
 * A private route: its own two pages, then the service for a request with one
 * of the keys, and a 401 for anything else, which never reaches the service.
 */
function gated(gate: NonNullable<Route['gate']>, proxy: object) {
	const signIn = gate.signIn
		? `<a href="${escapeHtml(gate.signIn)}">Open it from Tramline</a>, signed in to the organization it belongs to.`
		: 'Open it from Tramline, signed in to the organization it belongs to.';
	return {
		handler: 'subroute',
		routes: [
			{
				match: [{ path: [GATE_OPEN_PATH] }],
				handle: [
					{
						handler: 'static_response',
						status_code: 200,
						headers: pageHeaders(OPEN_SCRIPT),
						body: page('Opening…', '<p>Opening…</p>', OPEN_SCRIPT)
					}
				],
				terminal: true
			},
			// keys are hex, so they need no escaping in the pattern
			...(gate.keys.length
				? [
						{
							match: [
								{
									header_regexp: {
										Cookie: {
											pattern: `(?:^|;\\s*)${GATE_COOKIE}=(?:${gate.keys.join('|')})(?:;|$)`
										}
									}
								}
							],
							handle: [proxy],
							terminal: true
						}
					]
				: []),
			{
				handle: [
					{
						handler: 'static_response',
						status_code: 401,
						headers: pageHeaders(DENIED_SCRIPT),
						body: page(
							'Private service',
							`<h1>This service is private</h1><p id="m">${signIn}</p>`,
							DENIED_SCRIPT
						)
					}
				],
				terminal: true
			}
		]
	};
}

const proxyTo = (route: Route, behindTls: boolean) => ({
	handler: 'reverse_proxy',
	upstreams: route.upstreams.map((dial) => ({ dial })),
	// the request reached Cloudflare over HTTPS; apps building URLs need to know
	...(behindTls ? { headers: { request: { set: { 'X-Forwarded-Proto': ['https'] } } } } : {})
});

/** Routes for the hostnames, then a 404 for anything else. `https`: visitors arrive over HTTPS. */
function routesFor(list: Route[], https: boolean, { behindTls = false } = {}) {
	const routes: object[] = list.map((route) => ({
		match: [{ host: [route.host] }],
		handle: [
			// browsers must only ever reach HTTPS services over HTTPS again
			...(https
				? [
						{
							handler: 'headers',
							response: {
								set: {
									// a user's own domain may have other subdomains that aren't on HTTPS
									'Strict-Transport-Security': [
										route.custom ? 'max-age=31536000' : 'max-age=31536000; includeSubDomains'
									]
								}
							}
						}
					]
				: []),
			route.gate ? gated(route.gate, proxyTo(route, behindTls)) : proxyTo(route, behindTls)
		],
		terminal: true
	}));
	// someone opening a private service whose route hasn't arrived: a page that looks again
	routes.push({
		match: [{ path: [GATE_OPEN_PATH] }],
		handle: [
			{
				handler: 'static_response',
				status_code: 404,
				headers: pageHeaders(WAIT_SCRIPT),
				body: page('Opening…', '<p id="m">Opening…</p>', WAIT_SCRIPT)
			}
		],
		terminal: true
	});
	routes.push({
		match: [],
		handle: [
			{
				handler: 'static_response',
				status_code: 404,
				body: 'No Tramline service is deployed at this address.\n'
			}
		],
		terminal: true
	});
	return routes;
}

/**
 * Caddy JSON config routing each public hostname to its live deployment.
 * Every request is logged, as JSON on stdout, where the agent reads it (see
 * access.ts); Caddy's own messages stay on stderr. The tunnel server logs
 * under its own name, so the agent knows which requests the connector made.
 */
/** Let's Encrypt's check for a domain whose certificate is made on another node goes there. */
const challengeRoutes = (challenges: { host: string; dial: string }[]) =>
	challenges.map(({ host, dial }) => ({
		match: [{ host: [host], path: ['/.well-known/acme-challenge/*'] }],
		handle: [{ handler: 'reverse_proxy', upstreams: [{ dial }] }],
		terminal: true
	}));

export function caddyConfig(ingress: DesiredState['ingress'], certificates: string[] = []) {
	const tunnel = ingress.tunnel ?? null;
	const challenges = challengeRoutes(ingress.challenges ?? []);
	return {
		logging: {
			logs: {
				default: { exclude: ['http.log.access'] },
				access: {
					writer: { output: 'stdout' },
					encoder: { format: 'json' },
					include: ['http.log.access']
				}
			}
		},
		apps: {
			// domains whose certificate goes to a service, whether or not anything is routed there
			...(certificates.length ? { tls: { certificates: { automate: certificates } } } : {}),
			http: {
				servers: {
					tramline: {
						listen: ingress.tls ? [':443'] : [':80'],
						routes: [...(ingress.tls ? [] : challenges), ...routesFor(ingress.routes, ingress.tls)],
						logs: { default_logger_name: 'ingress' },
						...(ingress.tls ? {} : { automatic_https: { disable: true } })
					},
					// the check comes over plain HTTP. Caddy adds its own redirects to HTTPS after these
					...(ingress.tls && challenges.length
						? { challenges: { listen: [':80'], routes: challenges } }
						: {}),
					// Cloudflare terminates TLS and the connector delivers plain HTTP here, so
					// this server never redirects or asks for certificates. Forwarded headers
					// aren't trusted (service containers share networks with the ingress); the
					// visitor's address arrives in Cloudflare's own CF-Connecting-IP header.
					...(tunnel
						? {
								tunnel: {
									listen: [`:${tunnel.port}`],
									routes: routesFor(tunnel.routes, true, { behindTls: true }),
									logs: { default_logger_name: TUNNEL_LOGGER },
									automatic_https: { disable: true }
								}
							}
						: {})
				}
			}
		}
	};
}
