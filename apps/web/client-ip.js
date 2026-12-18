// The client's address for a request, worked out once in server.js and passed on in
// CLIENT_IP_HEADER, which rate limits (better-auth's sign-in limits) and getClientAddress() read.
//
// X-Forwarded-For is only believed when it comes from a trusted proxy: otherwise anyone talking
// to Tramline directly could put any address in it, and get a fresh rate limit with every
// request. By default the proxies trusted are those on private networks (Caddy, a tunnel
// connector or a load balancer beside Tramline); TRAMLINE_WEB_PROXIES replaces that list.
import { BlockList, isIP } from 'node:net';

export const CLIENT_IP_HEADER = 'x-tramline-client-ip';

/** Loopback and private ranges, where a proxy in front of Tramline would be. */
export const PRIVATE_RANGES = [
	'127.0.0.0/8',
	'10.0.0.0/8',
	'172.16.0.0/12',
	'192.168.0.0/16',
	'::1/128',
	'fc00::/7'
];

/**
 * The proxies whose X-Forwarded-For is believed, from TRAMLINE_WEB_PROXIES: addresses or
 * CIDR ranges separated by commas, `none`, or unset for the private ranges.
 * @param {string | undefined} setting
 */
export function trustedProxies(setting) {
	const value = setting?.trim();
	const ranges = !value
		? PRIVATE_RANGES
		: value === 'none'
			? []
			: value
					.split(',')
					.map((range) => range.trim())
					.filter(Boolean);
	const list = new BlockList();
	for (const range of ranges) {
		const [address = '', bits, ...rest] = range.split('/');
		const family = isIP(address);
		const max = family === 4 ? 32 : 128;
		const prefix = bits === undefined ? max : Number(bits);
		if (!family || rest.length || !Number.isInteger(prefix) || prefix < 0 || prefix > max) {
			throw new Error(`TRAMLINE_WEB_PROXIES: ${range} isn't an address or a CIDR range`);
		}
		list.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
	}
	return list;
}

/** `::ffff:192.0.2.1` is 192.0.2.1. */
const unmap = (/** @type {string} */ ip) =>
	ip.toLowerCase().startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;

/** @param {BlockList} list @param {string} ip */
const trusted = (list, ip) => {
	const family = isIP(ip);
	return family !== 0 && list.check(ip, family === 4 ? 'ipv4' : 'ipv6');
};

/**
 * The client's address: the connection's own, unless that is a trusted proxy, in which case
 * X-Forwarded-For is read from the right (each proxy appends the address it saw) to the first
 * address that isn't a trusted proxy.
 * @param {string | undefined} peer the connection's remote address
 * @param {string | string[] | undefined} forwardedFor the X-Forwarded-For header
 * @param {BlockList} proxies from trustedProxies()
 */
export function clientIp(peer, forwardedFor, proxies) {
	if (!peer) return null;
	let ip = unmap(peer);
	if (!trusted(proxies, ip) || !forwardedFor) return ip;
	const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor)
		.split(',')
		.map((hop) => hop.trim())
		.filter(Boolean);
	for (let i = hops.length - 1; i >= 0; i--) {
		const hop = unmap(hops[i] ?? '');
		// not an address: the last one a trusted proxy vouched for is as far as it goes
		if (!isIP(hop)) return ip;
		ip = hop;
		if (!trusted(proxies, hop)) return hop;
	}
	return ip;
}
