import { describe, expect, it } from 'vitest';
import { publicPlainHttp, requireSafeAgentUrl } from './plain-http';
import { testSettings } from './testing';

describe('plain HTTP to a public address', () => {
	it.each([
		['http://203.0.113.5:3000', '203.0.113.5:3000'],
		['http://tramline.example.com', 'tramline.example.com'],
		['http://[2001:db8::1]:3000', '[2001:db8::1]:3000'],
		['http://8.8.8.8', '8.8.8.8'],
		['http://[::ffff:8.8.8.8]', '[::ffff:808:808]']
	])('%s is', (url, host) => expect(publicPlainHttp(url)).toBe(host));

	it.each([
		'https://tramline.example.com',
		'http://localhost:4173',
		'http://127.0.0.1:3000',
		'http://192.168.1.20:3000',
		'http://10.0.0.5',
		'http://172.20.0.2:3000',
		'http://100.101.102.103:3000',
		'http://[::1]:3000',
		'http://[fd12::5]:3000',
		'http://[::ffff:192.168.1.2]:3000',
		'http://nas.lan:3000',
		'http://tramline.home.arpa',
		'http://box.internal',
		'http://tramline:3000',
		'http://tramline.test',
		null,
		'not a url'
	])('%s is not', (url) => expect(publicPlainHttp(url)).toBeNull());

	it('stops enrollment there unless TRAMLINE_INSECURE_HTTP allows it', () => {
		expect(() => requireSafeAgentUrl(testSettings, 'http://203.0.113.5:3000')).toThrow(
			'over plain HTTP'
		);
		expect(() =>
			requireSafeAgentUrl({ ...testSettings, insecureHttp: true }, 'http://203.0.113.5:3000')
		).not.toThrow();
		expect(() => requireSafeAgentUrl(testSettings, 'http://192.168.1.20:3000')).not.toThrow();
	});
});
