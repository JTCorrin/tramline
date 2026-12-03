import { describe, expect, it } from 'vitest';
import { assertSafeS3Destination, assertSafeS3Endpoint, isBlockedS3Ip } from './s3';

describe('S3 endpoint safety', () => {
	it.each([
		['0.0.0.0', true],
		['127.0.0.1', true],
		['169.254.169.254', true],
		['168.63.129.16', true],
		['10.231.0.5', true],
		['10.0.0.8', true],
		['172.20.1.1', true],
		['192.168.5.3', true],
		['100.64.0.1', true],
		['::ffff:169.254.169.254', true],
		['::ffff:a9fe:a9fe', true],
		['::', true],
		['::1', true],
		['0:0:0:0:0:0:0:1', true],
		['[fe80::1%eth0]', true],
		['fd00:ec2::254', true],
		['fd12:3456::1', true],
		['8.8.8.8', false],
		['172.32.0.1', false],
		['2001:db8::1', false],
		['::ffff:zz', false],
		['s3.amazonaws.com', false]
	])('%s blocked: %s', (address, blocked) => {
		expect(isBlockedS3Ip(address)).toBe(blocked);
	});

	it('allows private ranges when asked (a MinIO on the LAN), but never loopback, metadata or the mesh', () => {
		expect(isBlockedS3Ip('192.168.5.3', true)).toBe(false);
		expect(isBlockedS3Ip('10.0.0.8', true)).toBe(false);
		expect(isBlockedS3Ip('fd12:3456::1', true)).toBe(false);
		expect(isBlockedS3Ip('10.231.0.5', true)).toBe(true);
		expect(isBlockedS3Ip('127.0.0.1', true)).toBe(true);
		expect(isBlockedS3Ip('169.254.169.254', true)).toBe(true);
	});

	it('allows loopback only for a local install (a MinIO next to Tramline in development)', async () => {
		const local = { allowPrivate: true, allowLoopback: true };
		expect(isBlockedS3Ip('127.0.0.1', true, true)).toBe(false);
		expect(isBlockedS3Ip('::1', true, true)).toBe(false);
		// metadata and the mesh stay out of reach even then
		expect(isBlockedS3Ip('169.254.169.254', true, true)).toBe(true);
		expect(isBlockedS3Ip('10.231.0.1', true, true)).toBe(true);
		expect(assertSafeS3Endpoint('http://localhost:9000', local).port).toBe('9000');
		expect(assertSafeS3Endpoint('http://127.0.0.1:9000', local).hostname).toBe('127.0.0.1');
		expect((await assertSafeS3Destination('http://localhost:9000', local)).hostname).toBe(
			'localhost'
		);
		expect(() => assertSafeS3Endpoint('http://localhost:9000', { allowPrivate: true })).toThrow(
			'localhost'
		);
	});

	it('checks an endpoint URL before anything is sent to it', () => {
		expect(assertSafeS3Endpoint('https://s3.eu-west-2.amazonaws.com').hostname).toBe(
			's3.eu-west-2.amazonaws.com'
		);
		expect(() => assertSafeS3Endpoint('not a url')).toThrow('Invalid S3 endpoint URL');
		expect(() => assertSafeS3Endpoint('ftp://s3.test')).toThrow('http:// or https://');
		expect(() => assertSafeS3Endpoint('https://key:secret@s3.test')).toThrow(
			'embedded credentials'
		);
		expect(() => assertSafeS3Endpoint('http://localhost:9000')).toThrow('localhost');
		expect(() => assertSafeS3Endpoint('http://minio.localhost:9000')).toThrow('localhost');
		expect(() => assertSafeS3Endpoint('http://169.254.169.254/latest')).toThrow(
			'cannot point at 169.254.169.254'
		);
		expect(() => assertSafeS3Endpoint('http://[::1]:9000')).toThrow('cannot point at [::1]');
		expect(assertSafeS3Endpoint('http://192.168.5.3:9000', { allowPrivate: true }).port).toBe(
			'9000'
		);
	});

	it('skips the lookup for an address, or when asked to', async () => {
		expect((await assertSafeS3Destination('http://8.8.8.8:9000')).hostname).toBe('8.8.8.8');
		expect(
			(await assertSafeS3Destination('https://bucket.example.invalid', { resolve: false })).hostname
		).toBe('bucket.example.invalid');
		await expect(assertSafeS3Destination('http://10.0.0.8')).rejects.toThrow('cannot point at');
		await expect(assertSafeS3Destination('https://does-not-exist.invalid')).rejects.toThrow(
			'Could not resolve S3 host'
		);
	});
});
