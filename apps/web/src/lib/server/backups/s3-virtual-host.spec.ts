import { describe, expect, it, vi } from 'vitest';

// evil.test looks harmless; its buckets' names resolve into the mesh
vi.mock('node:dns/promises', () => ({
	lookup: async (host: string) => [
		{ address: host === 'evil.test' ? '93.184.216.34' : '10.231.0.5', family: 4 }
	]
}));

const { assertSafeS3Destination, objectUrl } = await import('./s3');

describe('a virtual-hosted bucket', () => {
	const target = {
		endpoint: 'http://evil.test',
		region: 'us-east-1',
		bucket: 'x',
		accessKeyId: 'id',
		secretAccessKey: 'secret',
		pathStyle: false
	};

	it("is checked at the host requests go to, not the endpoint's", async () => {
		const origin = objectUrl(target, 'backups/a.tar').origin;
		expect(origin).toBe('http://x.evil.test');
		await expect(assertSafeS3Destination(target.endpoint)).resolves.toBeTruthy();
		await expect(assertSafeS3Destination(origin)).rejects.toThrow(
			'S3 host x.evil.test resolves to a blocked address'
		);
		// path-style requests go to the endpoint itself
		expect(objectUrl({ ...target, pathStyle: true }, 'k').origin).toBe('http://evil.test');
	});
});
