import { isIP } from 'node:net';
import { AppError } from './api/errors';
import type { PlatformSettings } from './settings';

/** Names that only resolve on a private network (`.test` is reserved for testing: RFC 6761). */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa', '.test'];

export function isPrivateAddress(ip: string) {
	// an IPv4 address mapped into IPv6, which URLs write as `::ffff:c0a8:102`
	const mapped = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
	if (mapped) {
		const [hi, lo] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
		return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
	}
	if (isIP(ip) === 4) {
		const [a, b] = ip.split('.').map(Number) as [number, number];
		return (
			a === 10 ||
			a === 127 ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 100 && b >= 64 && b <= 127) || // CGNAT, and Tailscale's addresses
			(a === 169 && b === 254)
		);
	}
	const v6 = ip.toLowerCase();
	return v6 === '::1' || /^f[cd][0-9a-f]{2}:/.test(v6) || /^fe[89ab][0-9a-f]:/.test(v6);
}

/**
 * The host a URL reaches over plain HTTP beyond a private network, or null:
 * for an `https:` URL, a private or loopback address, or a name only a
 * private network resolves (`localhost`, `nas.lan`, a single label).
 */
export function publicPlainHttp(url: string | null | undefined): string | null {
	if (!url) return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'http:') return null;
	const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	if (isIP(host)) return isPrivateAddress(host) ? null : parsed.host;
	if (host === 'localhost' || !host.includes('.')) return null;
	if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
	return parsed.host;
}

/**
 * Refuses to send a machine to `url` to enroll when that's plain HTTP to a
 * public address: its join token, node token and the secrets in its desired
 * state would cross the network unencrypted. TRAMLINE_INSECURE_HTTP allows it.
 */
export function requireSafeAgentUrl(settings: PlatformSettings, url: string) {
	const host = publicPlainHttp(url);
	if (!host || settings.insecureHttp) return;
	throw new AppError(
		'conflict',
		`Nodes would reach this install at ${url} over plain HTTP, so their tokens and your services' secrets would cross the network unencrypted. Give TRAMLINE_AGENT_URL or TRAMLINE_URL an https:// address, or connect a Cloudflare tunnel (Nodes → + Add → Public Access Tunnel). To allow it anyway, set TRAMLINE_INSECURE_HTTP=true.`
	);
}
