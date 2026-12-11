import { describe, expect, it, vi } from 'vitest';
import { ApiError, createClient } from './index';

function mockFetch(status: number, body: unknown) {
	return vi.fn<typeof fetch>(
		async () =>
			new Response(status === 204 ? null : JSON.stringify(body), {
				status,
				headers: { 'content-type': 'application/json' }
			})
	);
}

describe('createClient', () => {
	it('maps getAll/get/create/update/remove onto REST calls', async () => {
		const fetch = mockFetch(200, { id: 'prj_1' });
		const client = createClient({ baseUrl: '/api/v1/', fetch });

		await client.projects.getAll();
		await client.projects.get('prj_1');
		await client.projects.create({ name: 'Demo' });
		await client.projects.update('prj_1', { name: 'Renamed' });
		await client.projects.remove('prj_1');

		const calls = fetch.mock.calls.map(([url, init]) => [init?.method, url, init?.body]);
		expect(calls).toEqual([
			['GET', '/api/v1/projects', undefined],
			['GET', '/api/v1/projects/prj_1', undefined],
			['POST', '/api/v1/projects', JSON.stringify({ name: 'Demo' })],
			['PATCH', '/api/v1/projects/prj_1', JSON.stringify({ name: 'Renamed' })],
			['DELETE', '/api/v1/projects/prj_1', undefined]
		]);
	});

	it('sends a bearer token when configured', async () => {
		const fetch = mockFetch(200, []);
		await createClient({
			baseUrl: 'https://t.example/api/v1',
			fetch,
			token: 'tok'
		}).projects.getAll();

		const headers = fetch.mock.calls[0]?.[1]?.headers as Record<string, string>;
		expect(headers.authorization).toBe('Bearer tok');
	});

	it('returns undefined for 204 responses', async () => {
		const client = createClient({ baseUrl: '/api/v1', fetch: mockFetch(204, null) });
		await expect(client.projects.remove('prj_1')).resolves.toBeUndefined();
	});

	it('throws ApiError with the error envelope', async () => {
		const fetch = mockFetch(422, {
			error: {
				code: 'validation_failed',
				message: 'Invalid input',
				issues: [{ path: 'name', message: 'Name is required' }]
			}
		});
		const client = createClient({ baseUrl: '/api/v1', fetch });

		const error = await client.projects.create({ name: '' }).catch((e) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({
			status: 422,
			code: 'validation_failed',
			issues: [{ path: 'name', message: 'Name is required' }]
		});
	});

	it('falls back to a generic error when the body is not an envelope', async () => {
		const client = createClient({ baseUrl: '/api/v1', fetch: mockFetch(502, 'bad gateway') });
		await expect(client.projects.getAll()).rejects.toMatchObject({ status: 502, code: 'internal' });
	});
});

describe('nested resources', () => {
	it('builds query strings and verb routes', async () => {
		const fetch = mockFetch(200, {});
		const client = createClient({ baseUrl: '/api/v1', fetch });

		await client.services.getAll({ projectId: 'prj_1' });
		await client.services.stageConfig('svc_1', 'env 1', { deploy: { replicas: 2 } });
		await client.variables.getAll({ environmentId: 'env_1' });
		await client.environments.deploy('env_1');

		expect(fetch.mock.calls.map(([url, init]) => `${init?.method} ${url}`)).toEqual([
			'GET /api/v1/services?projectId=prj_1',
			'PATCH /api/v1/services/svc_1/config?environmentId=env%201',
			'GET /api/v1/variables?environmentId=env_1',
			'POST /api/v1/environments/env_1/deploy'
		]);
	});

	it("browses a bucket's objects: pages, raw uploads, deletes with a body, download paths", async () => {
		const fetch = mockFetch(200, {});
		const client = createClient({ baseUrl: '/api/v1', fetch });

		await client.services.objects('svc_1', 'env_1');
		await client.services.objects('svc_1', 'env_1', { prefix: 'a b/', token: 't' });
		await client.services.uploadObject('svc_1', 'env_1', 'a b/x.bin', new Uint8Array([1, 2]));
		await client.services.uploadObject('svc_1', 'env_1', 'y.txt', new Blob(['hi']), 'text/plain');
		await client.services.deleteObjects('svc_1', { environmentId: 'env_1', keys: ['x'] });

		expect(fetch.mock.calls.map(([url, init]) => `${init?.method} ${url}`)).toEqual([
			'GET /api/v1/services/svc_1/bucket/objects?environmentId=env_1',
			'GET /api/v1/services/svc_1/bucket/objects?environmentId=env_1&prefix=a+b%2F&token=t',
			'PUT /api/v1/services/svc_1/bucket/objects?environmentId=env_1&key=a+b%2Fx.bin',
			'PUT /api/v1/services/svc_1/bucket/objects?environmentId=env_1&key=y.txt',
			'DELETE /api/v1/services/svc_1/bucket/objects'
		]);
		const [, upload, text, remove] = fetch.mock.calls.slice(1).map(([, init]) => init!);
		expect(upload).toMatchObject({
			body: new Uint8Array([1, 2]),
			headers: { 'content-type': 'application/octet-stream' }
		});
		expect(text!.headers).toMatchObject({ 'content-type': 'text/plain' });
		expect(remove).toMatchObject({
			body: JSON.stringify({ environmentId: 'env_1', keys: ['x'] }),
			headers: { 'content-type': 'application/json' }
		});
		expect(client.services.objectDownloadPath('svc_1', 'env_1', 'a b/x.bin')).toBe(
			'/services/svc_1/bucket/objects/download?environmentId=env_1&key=a+b%2Fx.bin'
		);
	});

	it('encodes path parameters and rejects dot-traversal or invalid tokens/JSON', async () => {
		const fetch = mockFetch(200, {});
		const client = createClient({ baseUrl: '/api/v1///', fetch });

		await client.environments.canvas('../tokens#');
		await client.deployments.logs('../audit-log?x=1');
		expect(fetch.mock.calls.map(([url]) => url)).toEqual([
			'/api/v1/environments/..%2Ftokens%23/canvas',
			'/api/v1/deployments/..%2Faudit-log%3Fx%3D1/logs?format=json&tail=200'
		]);

		expect(() => client.environments.canvas('..')).toThrow(ApiError);
		expect(() => client.environments.canvas('')).toThrow(ApiError);
		expect(() => createClient({ baseUrl: '/api/v1', token: 'bad\r\ntoken' })).toThrow(ApiError);

		const htmlClient = createClient({
			baseUrl: '/api/v1',
			fetch: async () => new Response('<html>not json</html>', { status: 200 })
		});
		await expect(htmlClient.projects.getAll()).rejects.toMatchObject({
			status: 200,
			code: 'internal'
		});
	});
});
