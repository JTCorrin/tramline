import { describe, expect, it } from 'vitest';
import { cidr, portSources } from './ports';

describe('public ports, as firewalls compare them', () => {
	it('writes addresses as blocks without host bits', () => {
		expect(cidr('203.0.113.7')).toBe('203.0.113.7/32');
		expect(cidr('203.0.113.7/24')).toBe('203.0.113.0/24');
		expect(cidr('255.255.255.255/1')).toBe('128.0.0.0/1');
		expect(cidr('0.0.0.0/0')).toBe('0.0.0.0/0');
		for (const bad of ['', '203.0.113', '203.0.113.256', '203.0.113.7/33', '::/0', 'localhost']) {
			expect(() => cidr(bad)).toThrow("isn't an IPv4 address");
		}
	});

	it('gives each port once, in order, with each source once', () => {
		expect(
			portSources([
				{ port: 993, allow: ['203.0.113.7', '198.51.100.9/24', '203.0.113.7/32'] },
				{ port: 25, allow: ['203.0.113.7', '0.0.0.0/0'] }
			])
		).toEqual([
			{ port: 25, sources: ['0.0.0.0/0'] },
			{ port: 993, sources: ['198.51.100.0/24', '203.0.113.7/32'] }
		]);
	});

	it('refuses a port nobody may connect to, which some firewalls read as anyone', () => {
		expect(() => portSources([{ port: 25, allow: [] }])).toThrow('nobody allowed');
	});
});
