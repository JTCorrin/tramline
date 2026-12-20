import { describe, expect, it } from 'vitest';
// server.js's own module, outside the build
import { clientIp, trustedProxies } from '../../../client-ip.js';

describe("the client's address", () => {
	const defaults = trustedProxies(undefined);

	it("is the connection's own when it doesn't come from a trusted proxy", () => {
		// anyone on the internet can send X-Forwarded-For; it would dodge rate limits
		expect(clientIp('203.0.113.7', '1.2.3.4', defaults)).toBe('203.0.113.7');
		expect(clientIp('203.0.113.7', undefined, defaults)).toBe('203.0.113.7');
		expect(clientIp('::ffff:203.0.113.7', '1.2.3.4', defaults)).toBe('203.0.113.7');
		expect(clientIp('2001:db8::5', '1.2.3.4', defaults)).toBe('2001:db8::5');
		expect(clientIp(undefined, '1.2.3.4', defaults)).toBeNull();
	});

	it('comes from X-Forwarded-For through trusted proxies, read from the right', () => {
		// Caddy or a tunnel connector beside Tramline
		expect(clientIp('172.18.0.3', '198.51.100.9', defaults)).toBe('198.51.100.9');
		expect(clientIp('::1', '198.51.100.9', defaults)).toBe('198.51.100.9');
		// a client-sent address is to the left of the one the proxy saw, and is ignored
		expect(clientIp('10.0.0.2', '1.2.3.4, 198.51.100.9', defaults)).toBe('198.51.100.9');
		expect(clientIp('10.0.0.2', ['1.2.3.4', '198.51.100.9, 10.0.0.9'], defaults)).toBe(
			'198.51.100.9'
		);
		// every hop private: the furthest one
		expect(clientIp('127.0.0.1', '192.168.1.20, 10.0.0.9', defaults)).toBe('192.168.1.20');
		// garbage stops at the last address a trusted proxy vouched for
		expect(clientIp('10.0.0.2', 'not-an-ip, 10.0.0.9', defaults)).toBe('10.0.0.9');
		expect(clientIp('10.0.0.2', 'not-an-ip', defaults)).toBe('10.0.0.2');
		expect(clientIp('10.0.0.2', '', defaults)).toBe('10.0.0.2');
	});

	it('trusts exactly the proxies TRAMLINE_WEB_PROXIES lists', () => {
		const none = trustedProxies('none');
		expect(clientIp('127.0.0.1', '198.51.100.9', none)).toBe('127.0.0.1');
		const listed = trustedProxies(' 203.0.113.0/24, 2001:db8::1 ');
		expect(clientIp('203.0.113.50', '198.51.100.9', listed)).toBe('198.51.100.9');
		expect(clientIp('2001:db8::1', '198.51.100.9', listed)).toBe('198.51.100.9');
		expect(clientIp('10.0.0.2', '198.51.100.9', listed)).toBe('10.0.0.2');
		for (const bad of ['nope', '10.0.0.0/33', '10.0.0.0/8/1', '::1/129']) {
			expect(() => trustedProxies(bad)).toThrow("isn't an address or a CIDR range");
		}
	});
});
