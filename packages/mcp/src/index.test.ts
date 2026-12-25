import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClient } from '@tramline/client';
import { describe, expect, it } from 'vitest';
import { createTramlineServer, handleHttpRequest } from './index';

interface Seen {
	method: string;
	path: string;
	body: unknown;
	auth: string | null;
}

/** A Tramline API that records requests and answers from a table. */
function fakeApi(answers: Record<string, unknown> = {}) {
	const seen: Seen[] = [];
	const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		const path = url.pathname.replace(/^\/api\/v1/, '') + url.search;
		seen.push({
			method,
			path,
			body: !init?.body
				? undefined
				: init.body instanceof Uint8Array
					? {
							bytes: Buffer.from(init.body).toString('base64'),
							type: new Headers(init.headers).get('content-type')
						}
					: JSON.parse(String(init.body)),
			auth: new Headers(init?.headers).get('authorization')
		});
		const key = `${method} ${path}`;
		if (key in answers) {
			const answer = answers[key];
			if (answer instanceof Response) return answer;
			return answer === undefined ? new Response(null, { status: 204 }) : Response.json(answer);
		}
		return Response.json({ ok: true });
	};
	const client = createClient({ baseUrl: 'https://tramline.test/api/v1', token: 'tl_test', fetch });
	return { client, seen };
}

async function connect(answers?: Record<string, unknown>) {
	const api = fakeApi(answers);
	const [a, b] = InMemoryTransport.createLinkedPair();
	await createTramlineServer(api.client).connect(a);
	const mcp = new Client({ name: 'test', version: '1' });
	await mcp.connect(b);
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const result = (await mcp.callTool({ name, arguments: args })) as {
			content: { text: string }[];
			isError?: boolean;
		};
		return { ...result, text: result.content[0]!.text };
	};
	return { ...api, mcp, call };
}

describe('Tramline MCP server', () => {
	it('summarises scans in list_deployments, and get_deployment has the findings', async () => {
		const finding = {
			id: 'CVE-2026-0001',
			severity: 'HIGH',
			pkg: 'openssl',
			installed: '3.0.0',
			fixed: '3.0.1',
			title: 'A flaw'
		};
		const scan = {
			scanner: 'Trivy 0.75.0',
			outcome: 'warned',
			counts: { CRITICAL: 0, HIGH: 2 },
			fixableCritical: 0,
			findings: [finding, finding],
			error: null,
			scannedAt: '2026-12-10T09:00:00.000Z'
		};
		const deployment = { id: 'dep_1', status: 'online', scan };
		const { call } = await connect({
			'GET /deployments?serviceId=svc_1&environmentId=env_1': [
				deployment,
				{ id: 'dep_0', status: 'removed', scan: null }
			],
			'GET /deployments/dep_1': deployment
		});
		const list = await call('list_deployments', { serviceId: 'svc_1', environmentId: 'env_1' });
		expect(list.isError).toBeFalsy();
		expect(JSON.parse(list.text)).toEqual([
			{ id: 'dep_1', status: 'online', scan: { ...scan, findings: 2 } },
			{ id: 'dep_0', status: 'removed', scan: null }
		]);
		const one = await call('get_deployment', { deploymentId: 'dep_1' });
		expect(JSON.parse(one.text).scan.findings).toEqual([finding, finding]);
	});

	it('offers the tools, marking deploy and discard destructive and reads read-only', async () => {
		const { mcp } = await connect();
		const { tools } = await mcp.listTools();
		const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
		expect(Object.keys(byName).sort()).toEqual([
			'add_domain',
			'add_template',
			'back_up_now',
			'create_environment',
			'create_service',
			'delete_bucket_objects',
			'delete_service',
			'deploy',
			'discard_changes',
			'drain_node',
			'get_bucket',
			'get_canvas',
			'get_deployment',
			'get_deployment_logs',
			'get_service_config',
			'get_staged_changes',
			'list_backups',
			'list_bucket_objects',
			'list_deployments',
			'list_domains',
			'list_environments',
			'list_moves',
			'list_node_sizes',
			'list_nodes',
			'list_projects',
			'list_templates',
			'list_variables',
			'move_services',
			'read_docs',
			'redeploy',
			'remove_domain',
			'resize_node',
			'restart_node',
			'restore_backup',
			'save_environment_as_template',
			'search_docs',
			'set_backup_schedule',
			'set_variables',
			'update_node',
			'update_service_config',
			'upload_bucket_object',
			'verify_backup',
			'verify_domain'
		]);
		for (const name of [
			'delete_service',
			'redeploy',
			'remove_domain',
			'restart_node',
			'resize_node',
			'drain_node',
			'upload_bucket_object',
			'delete_bucket_objects',
			'restore_backup'
		]) {
			expect(byName[name]!.annotations).toMatchObject({ destructiveHint: true });
		}
		for (const name of [
			'get_service_config',
			'list_variables',
			'list_domains',
			'list_node_sizes',
			'list_bucket_objects',
			'list_backups',
			'read_docs',
			'search_docs'
		]) {
			expect(byName[name]!.annotations).toMatchObject({ readOnlyHint: true });
		}
		expect(byName.add_template!.annotations).toMatchObject({ destructiveHint: true });
		expect(byName.deploy!.annotations).toMatchObject({ destructiveHint: true });
		expect(byName.discard_changes!.annotations).toMatchObject({ destructiveHint: true });
		expect(byName.list_projects!.annotations).toMatchObject({ readOnlyHint: true });
		expect(mcp.getInstructions()).toContain('Changes are staged first');
	});

	it.each([
		['list_projects', {}, 'GET', '/projects', undefined],
		['list_nodes', {}, 'GET', '/nodes', undefined],
		[
			'move_services',
			{ nodeId: 'node_1', to: 'node_2', dryRun: true },
			'POST',
			'/nodes/node_1/move',
			{ to: 'node_2', dryRun: true }
		],
		['list_moves', { nodeId: 'node_1' }, 'GET', '/nodes/node_1/moves', undefined],
		['restart_node', { nodeId: 'node_1' }, 'POST', '/nodes/node_1/restart', {}],
		[
			'resize_node',
			{ nodeId: 'node_1', offer: 'e2-standard-4' },
			'POST',
			'/nodes/node_1/resize',
			{ offer: 'e2-standard-4' }
		],
		['list_node_sizes', { nodeId: 'node_1' }, 'GET', '/nodes/node_1/sizes', undefined],
		[
			'update_node',
			{ nodeId: 'node_1', builds: 'only' },
			'PATCH',
			'/nodes/node_1',
			{ builds: 'only' }
		],
		[
			'update_node',
			{ nodeId: 'node_1', cordoned: true },
			'PATCH',
			'/nodes/node_1',
			{ cordoned: true }
		],
		['drain_node', { nodeId: 'node_1' }, 'POST', '/nodes/node_1/drain', {}],
		[
			'drain_node',
			{ nodeId: 'node_1', moveTo: 'node_2' },
			'POST',
			'/nodes/node_1/drain',
			{ moveTo: 'node_2' }
		],
		[
			'list_bucket_objects',
			{ serviceId: 'svc_1', environmentId: 'env_1', prefix: 'img/' },
			'GET',
			'/services/svc_1/bucket/objects?environmentId=env_1&prefix=img%2F',
			undefined
		],
		[
			'delete_bucket_objects',
			{ serviceId: 'svc_1', environmentId: 'env_1', keys: ['a.txt', 'img/b.png'] },
			'DELETE',
			'/services/svc_1/bucket/objects',
			{ environmentId: 'env_1', keys: ['a.txt', 'img/b.png'] }
		],
		['back_up_now', { volumeId: 'vol_1' }, 'POST', '/backups', { volumeId: 'vol_1' }],
		['verify_backup', { backupId: 'backup_1' }, 'POST', '/backups/backup_1/verify', {}],
		[
			'set_backup_schedule',
			{ volumeId: 'vol_1', schedule: 'daily', retention: 14 },
			'PATCH',
			'/volumes/vol_1',
			{ backupSchedule: 'daily', backupRetention: 14 }
		],
		[
			'set_backup_schedule',
			{ volumeId: 'vol_1', retention: 3 },
			'PATCH',
			'/volumes/vol_1',
			{ backupRetention: 3 }
		],
		['list_templates', {}, 'GET', '/templates', undefined],
		[
			'add_template',
			{ projectId: 'prj_1', template: 'supabase', answers: { SITE_URL: 'https://a.example' } },
			'POST',
			'/projects/prj_1/templates',
			{ template: 'supabase', answers: { SITE_URL: 'https://a.example' }, deploy: null }
		],
		[
			'save_environment_as_template',
			{ environmentId: 'env_1', id: 'our-stack', name: 'Our stack', tagline: 'API and Postgres' },
			'POST',
			'/environments/env_1/template',
			{
				id: 'our-stack',
				name: 'Our stack',
				tagline: 'API and Postgres',
				description: '',
				save: true
			}
		],
		[
			'list_environments',
			{ projectId: 'prj_1' },
			'GET',
			'/environments?projectId=prj_1',
			undefined
		],
		[
			'create_environment',
			{ projectId: 'prj_1', name: 'staging', copyFrom: 'env_1' },
			'POST',
			'/environments',
			{ projectId: 'prj_1', name: 'staging', copyFrom: 'env_1' }
		],
		['get_canvas', { environmentId: 'env_1' }, 'GET', '/environments/env_1/canvas', undefined],
		[
			'create_service',
			{ projectId: 'prj_1', kind: 'database', engine: 'postgres' },
			'POST',
			'/services',
			{ projectId: 'prj_1', kind: 'database', engine: 'postgres' }
		],
		[
			'create_service',
			{ projectId: 'prj_1', kind: 'bucket' },
			'POST',
			'/services',
			{ projectId: 'prj_1', kind: 'bucket' }
		],
		[
			'get_bucket',
			{ serviceId: 'svc_1', environmentId: 'env_1' },
			'GET',
			'/services/svc_1/bucket?environmentId=env_1',
			undefined
		],
		[
			'delete_service',
			{ serviceId: 'svc_1', confirm: 'Bucket' },
			'DELETE',
			'/services/svc_1?confirm=Bucket',
			undefined
		],
		[
			'create_service',
			{ projectId: 'prj_1', kind: 'image', image: 'traefik/whoami' },
			'POST',
			'/services',
			{ projectId: 'prj_1', kind: 'image', source: { type: 'image', image: 'traefik/whoami' } }
		],
		[
			'create_service',
			{ projectId: 'prj_1', kind: 'repo', repo: 'https://github.com/acme/api' },
			'POST',
			'/services',
			{
				projectId: 'prj_1',
				kind: 'repo',
				source: {
					type: 'repo',
					repo: 'https://github.com/acme/api',
					branch: 'main',
					rootDirectory: '/'
				}
			}
		],
		[
			'update_service_config',
			{ serviceId: 'svc_1', environmentId: 'env_1', patch: { networking: { port: 3000 } } },
			'PATCH',
			'/services/svc_1/config?environmentId=env_1',
			{ networking: { port: 3000 } }
		],
		[
			'set_variables',
			{
				environmentId: 'env_1',
				serviceId: 'svc_1',
				set: { DATABASE_URL: '${{Postgres.DATABASE_URL}}' }
			},
			'PATCH',
			'/variables',
			{
				environmentId: 'env_1',
				serviceId: 'svc_1',
				set: { DATABASE_URL: '${{Postgres.DATABASE_URL}}' },
				unset: []
			}
		],
		[
			'set_variables',
			{ environmentId: 'env_1', unset: ['OLD'] },
			'PATCH',
			'/variables',
			{ environmentId: 'env_1', serviceId: null, set: {}, unset: ['OLD'] }
		],
		[
			'get_staged_changes',
			{ environmentId: 'env_1' },
			'GET',
			'/environments/env_1/changes',
			undefined
		],
		['deploy', { environmentId: 'env_1' }, 'POST', '/environments/env_1/deploy', {}],
		[
			'discard_changes',
			{ environmentId: 'env_1' },
			'DELETE',
			'/environments/env_1/changes',
			undefined
		],
		[
			'list_deployments',
			{ serviceId: 'svc_1', environmentId: 'env_1' },
			'GET',
			'/deployments?serviceId=svc_1&environmentId=env_1',
			undefined
		],
		['get_deployment', { deploymentId: 'dep_1' }, 'GET', '/deployments/dep_1', undefined],
		[
			'get_service_config',
			{ serviceId: 'svc_1', environmentId: 'env_1' },
			'GET',
			'/services/svc_1/config?environmentId=env_1',
			undefined
		],
		[
			'list_domains',
			{ serviceId: 'svc_1', environmentId: 'env_1' },
			'GET',
			'/domains?serviceId=svc_1&environmentId=env_1',
			undefined
		],
		['verify_domain', { domainId: 'dom_1' }, 'POST', '/domains/dom_1/verify', {}],
		['remove_domain', { domainId: 'dom_1' }, 'DELETE', '/domains/dom_1', undefined],
		['delete_service', { serviceId: 'svc_1' }, 'DELETE', '/services/svc_1', undefined],
		['redeploy', { deploymentId: 'dep_1' }, 'POST', '/deployments/dep_1/redeploy', {}],
		[
			'redeploy',
			{ deploymentId: 'dep_1', rebuild: true },
			'POST',
			'/deployments/dep_1/redeploy',
			{ rebuild: true }
		]
	])('%s calls the API', async (tool, args, method, path, body) => {
		// list_deployments reshapes what it gets, so it needs a list
		const { call, seen } = await connect(
			tool === 'list_deployments' ? { [`${method} ${path}`]: [] } : undefined
		);
		const result = await call(tool, args);
		expect(result.isError).toBeFalsy();
		expect(seen).toEqual([{ method, path, body, auth: 'Bearer tl_test' }]);
	});

	it('uploads an object from text or base64, and wants exactly one of them', async () => {
		const { call, seen } = await connect({
			'PUT /services/svc_1/bucket/objects?environmentId=env_1&key=site%2Fhello.txt': undefined,
			'PUT /services/svc_1/bucket/objects?environmentId=env_1&key=logo.png': undefined
		});
		const ids = { serviceId: 'svc_1', environmentId: 'env_1' };
		const text = await call('upload_bucket_object', {
			...ids,
			key: 'site/hello.txt',
			text: 'héllo'
		});
		expect(text.isError).toBeFalsy();
		expect(JSON.parse(text.text)).toEqual({ key: 'site/hello.txt', bytes: 6 });
		expect(seen.at(-1)).toMatchObject({
			method: 'PUT',
			body: {
				bytes: Buffer.from('héllo').toString('base64'),
				type: 'text/plain; charset=utf-8'
			}
		});

		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
		const binary = await call('upload_bucket_object', {
			...ids,
			key: 'logo.png',
			base64: png,
			contentType: 'image/png'
		});
		expect(binary.isError).toBeFalsy();
		expect(seen.at(-1)).toMatchObject({ body: { bytes: png, type: 'image/png' } });

		const requests = seen.length;
		for (const content of [{}, { text: 'a', base64: png }]) {
			const refused = await call('upload_bucket_object', { ...ids, key: 'x', ...content });
			expect(refused).toMatchObject({
				isError: true,
				text: 'Give the content as either text or base64'
			});
		}
		expect(seen).toHaveLength(requests);
	});

	it('says how many objects it deleted', async () => {
		const { call } = await connect({ 'DELETE /services/svc_1/bucket/objects': undefined });
		const result = await call('delete_bucket_objects', {
			serviceId: 'svc_1',
			environmentId: 'env_1',
			keys: ['a', 'b']
		});
		expect(JSON.parse(result.text)).toEqual({ deleted: 2 });
	});

	it('lists backups per volume, newest first, up to the limit', async () => {
		const backup = (id: string) => ({ id, volumeId: 'vol_1', status: 'succeeded' });
		const { call } = await connect({
			'GET /volumes?serviceId=svc_1&environmentId=env_1': [
				{ id: 'vol_1', serviceId: 'svc_1', backupSchedule: 'daily' }
			],
			'GET /backups?volumeId=vol_1': [backup('backup_3'), backup('backup_2'), backup('backup_1')]
		});
		const result = await call('list_backups', {
			serviceId: 'svc_1',
			environmentId: 'env_1',
			limit: 2
		});
		expect(JSON.parse(result.text)).toEqual([
			{
				id: 'vol_1',
				serviceId: 'svc_1',
				backupSchedule: 'daily',
				backups: [backup('backup_3'), backup('backup_2')],
				totalBackups: 3
			}
		]);
	});

	it('wants a schedule or a retention', async () => {
		const { call, seen } = await connect();
		expect(await call('set_backup_schedule', { volumeId: 'vol_1' })).toMatchObject({
			isError: true,
			text: 'Give a schedule, a retention, or both'
		});
		expect(seen).toEqual([]);
	});

	describe('restore_backup', () => {
		const answers = {
			'GET /services/svc_1': { id: 'svc_1', name: 'Postgres' },
			'GET /volumes?serviceId=svc_1&environmentId=env_1': [{ id: 'vol_1' }],
			'GET /backups?volumeId=vol_1': [{ id: 'backup_1', volumeId: 'vol_1' }],
			'POST /backups/backup_1/restore': { id: 'backup_1', restore: { status: 'pending' } }
		};
		const args = { serviceId: 'svc_1', environmentId: 'env_1', backupId: 'backup_1' };
		const restores = (seen: Seen[]) => seen.filter((r) => r.path.endsWith('/restore'));

		it("restores once confirm is the service's name", async () => {
			const { call, seen } = await connect(answers);
			const result = await call('restore_backup', { ...args, confirm: 'Postgres' });
			expect(result.isError).toBeFalsy();
			expect(JSON.parse(result.text)).toMatchObject({ restore: { status: 'pending' } });
			expect(restores(seen)).toEqual([
				{ method: 'POST', path: '/backups/backup_1/restore', body: {}, auth: 'Bearer tl_test' }
			]);
		});

		it('refuses another name', async () => {
			const { call, seen } = await connect(answers);
			expect(await call('restore_backup', { ...args, confirm: 'postgres' })).toMatchObject({
				isError: true,
				text: "Restoring replaces Postgres's data. Once the user has agreed, set confirm to its name."
			});
			expect(restores(seen)).toEqual([]);
		});

		it("refuses a backup that isn't the service's in that environment", async () => {
			const { call, seen } = await connect(answers);
			const result = await call('restore_backup', {
				...args,
				backupId: 'backup_other',
				confirm: 'Postgres'
			});
			expect(result).toMatchObject({
				isError: true,
				text: "That backup isn't one of Postgres's in this environment; list_backups shows them"
			});
			expect(restores(seen)).toEqual([]);
		});
	});

	it("says how to reference a bucket's variables", async () => {
		const { call } = await connect({
			'GET /variables?environmentId=env_1&serviceId=svc_b': [],
			'GET /services/svc_b': { id: 'svc_b', name: 'Files', kind: 'bucket' }
		});
		const result = JSON.parse(
			(await call('list_variables', { environmentId: 'env_1', serviceId: 'svc_b' })).text
		);
		expect(result.bucket).toMatch(/S3_ENDPOINT, S3_BUCKET/);
		expect(result.bucket).toContain('${{Files.S3_BUCKET}}');
	});

	it("lists a service's variables with sealed values hidden, and what it provides", async () => {
		const { call, seen } = await connect({
			'GET /variables?environmentId=env_1&serviceId=svc_1': [
				{ key: 'POSTGRES_USER', value: 'app', sealed: false, staged: null },
				{ key: 'POSTGRES_PASSWORD', value: null, sealed: true, staged: 'modified' }
			],
			'GET /services/svc_1': { id: 'svc_1', name: 'Postgres' }
		});
		const result = JSON.parse(
			(await call('list_variables', { environmentId: 'env_1', serviceId: 'svc_1' })).text
		);
		expect(result).toMatchObject({
			service: 'Postgres',
			referenceAs: '${{Postgres.KEY}}',
			variables: [
				{ key: 'POSTGRES_USER', value: 'app', sealed: false, staged: null },
				{ key: 'POSTGRES_PASSWORD', value: '[sealed]', sealed: true, staged: 'modified' }
			]
		});
		expect(result.provided.map((v: { key: string }) => v.key)).toContain('TRAMLINE_PRIVATE_DOMAIN');
		expect(seen.map((r) => r.method)).toEqual(['GET', 'GET']);
	});

	it("lists an environment's shared variables", async () => {
		const { call, seen } = await connect({
			'GET /variables?environmentId=env_1': [
				{ key: 'REGION', value: 'eu', sealed: false, staged: 'added' }
			]
		});
		const result = JSON.parse((await call('list_variables', { environmentId: 'env_1' })).text);
		expect(result).toEqual({
			shared: true,
			referenceAs: '${{shared.KEY}}',
			variables: [{ key: 'REGION', value: 'eu', sealed: false, staged: 'added' }]
		});
		expect(seen).toHaveLength(1);
	});

	it('adds a domain and says which DNS records to make', async () => {
		const domain = (route: 'direct' | 'tunnel', target: string | null) => ({
			id: 'dom_1',
			serviceId: 'svc_1',
			environmentId: 'env_1',
			hostname: 'app.example.com',
			status: 'pending',
			route,
			verification: { name: '_tramline.app.example.com', value: 'tramline-verify=abc' },
			target,
			error: null,
			checkedAt: null,
			verifiedAt: null
		});
		const txt = { type: 'TXT', name: '_tramline.app.example.com', value: 'tramline-verify=abc' };
		const args = { serviceId: 'svc_1', environmentId: 'env_1', hostname: 'app.example.com' };

		const direct = await connect({
			'POST /domains': domain('direct', 'api-x.tramline.example.com')
		});
		expect(JSON.parse((await direct.call('add_domain', args)).text).dnsRecords).toEqual([
			txt,
			{ type: 'CNAME', name: 'app.example.com', value: 'api-x.tramline.example.com' }
		]);
		expect(direct.seen[0]!.body).toEqual(args);

		const undeployed = await connect({ 'POST /domains': domain('direct', null) });
		const later = JSON.parse((await undeployed.call('add_domain', args)).text).dnsRecords;
		expect(later[1].value).toMatch(/once it has one/);

		const tunnel = await connect({ 'POST /domains': domain('tunnel', null) });
		const viaTunnel = JSON.parse(
			(await tunnel.call('add_domain', { ...args, route: 'tunnel' })).text
		);
		expect(viaTunnel.dnsRecords).toEqual([txt]);
		expect(viaTunnel.next).toMatch(/verify_domain/);
	});

	it('redeploys the latest deployment of a service, or says why it cannot', async () => {
		const { call, seen } = await connect({
			'GET /deployments?serviceId=svc_1&environmentId=env_1': [{ id: 'dep_9' }, { id: 'dep_8' }],
			'GET /deployments?serviceId=svc_2&environmentId=env_1': []
		});
		expect(
			(await call('redeploy', { serviceId: 'svc_1', environmentId: 'env_1' })).isError
		).toBeFalsy();
		expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
			'GET /deployments?serviceId=svc_1&environmentId=env_1',
			'POST /deployments/dep_9/redeploy'
		]);
		expect(await call('redeploy', { serviceId: 'svc_2', environmentId: 'env_1' })).toMatchObject({
			isError: true,
			text: expect.stringMatching(/never been deployed/)
		});
		expect(await call('redeploy', { serviceId: 'svc_1' })).toMatchObject({
			isError: true,
			text: 'Give deploymentId, or serviceId and environmentId'
		});
	});

	it("passes on the API's refusal when the token can't delete", async () => {
		const { call } = await connect({
			'DELETE /services/svc_1': Response.json(
				{ error: { code: 'forbidden', message: 'This token needs the deploy scope' } },
				{ status: 403 }
			)
		});
		expect(await call('delete_service', { serviceId: 'svc_1' })).toMatchObject({
			isError: true,
			text: 'This token needs the deploy scope'
		});
	});

	it('reads deployment logs as lines', async () => {
		const lines = [
			{ deploymentId: 'dep_1', ts: '2026-10-25T10:00:00.000Z', stream: 'system', line: 'Queued' },
			{ deploymentId: 'dep_1', ts: '2026-10-25T10:00:01.000Z', stream: 'stdout', line: 'listening' }
		];
		const { call, seen } = await connect({
			'GET /deployments/dep_1/logs?format=json&tail=50': lines
		});
		const result = await call('get_deployment_logs', { deploymentId: 'dep_1', tail: 50 });
		expect(JSON.parse(result.text)).toEqual([
			'2026-10-25T10:00:00.000Z [system] Queued',
			'2026-10-25T10:00:01.000Z [stdout] listening'
		]);
		expect(seen[0]!.path).toBe('/deployments/dep_1/logs?format=json&tail=50');
	});

	it('returns API errors as tool errors the model can act on', async () => {
		const { call } = await connect({
			'POST /environments/env_1/deploy': Response.json(
				{ error: { code: 'forbidden', message: 'This token needs the deploy scope' } },
				{ status: 403 }
			),
			'POST /services': Response.json(
				{
					error: {
						code: 'validation_failed',
						message: 'Invalid input',
						issues: [{ path: 'name', message: 'Too long' }]
					}
				},
				{ status: 422 }
			)
		});
		expect(await call('deploy', { environmentId: 'env_1' })).toMatchObject({
			isError: true,
			text: 'This token needs the deploy scope'
		});
		const invalid = await call('create_service', { projectId: 'prj_1', kind: 'image', image: 'x' });
		expect(invalid.isError).toBe(true);
		expect(invalid.text).toContain('Invalid input: [{"path":"name","message":"Too long"}]');
	});

	it('reports network failures, and leaves out a source it was not given', async () => {
		const offline = createClient({
			baseUrl: 'https://tramline.test/api/v1',
			token: 'tl_test',
			fetch: async () => {
				throw new Error('connect ECONNREFUSED');
			}
		});
		const strange = createClient({
			baseUrl: 'https://tramline.test/api/v1',
			token: 'tl_test',
			fetch: async () => {
				throw 'something odd';
			}
		});
		for (const [client, message] of [
			[offline, 'connect ECONNREFUSED'],
			[strange, 'something odd']
		] as const) {
			const [a, b] = InMemoryTransport.createLinkedPair();
			await createTramlineServer(client).connect(a);
			const mcp = new Client({ name: 'test', version: '1' });
			await mcp.connect(b);
			const result = (await mcp.callTool({ name: 'list_projects', arguments: {} })) as {
				content: { text: string }[];
				isError: boolean;
			};
			expect(result).toMatchObject({ isError: true, content: [{ text: message }] });
		}

		const { call, seen } = await connect();
		await call('create_service', { projectId: 'prj_1', kind: 'image' });
		expect(seen[0]!.body).toEqual({ projectId: 'prj_1', kind: 'image' });
		await call('get_deployment_logs', { deploymentId: 'dep_1' });
		expect(seen[1]!.path).toBe('/deployments/dep_1/logs?format=json&tail=200');
	});

	it('serves the canvas and logs as resources, and a prompt', async () => {
		const { mcp } = await connect({
			'GET /environments/env_1/canvas': { environmentId: 'env_1', services: [], edges: [] },
			'GET /deployments/dep_1/logs?format=json&tail=200': [
				{ deploymentId: 'dep_1', ts: 't', stream: 'stdout', line: 'hi' }
			]
		});
		const canvas = await mcp.readResource({ uri: 'tramline://environment/env_1/canvas' });
		expect(JSON.parse((canvas.contents[0] as { text: string }).text)).toEqual({
			environmentId: 'env_1',
			services: [],
			edges: []
		});
		const logs = await mcp.readResource({ uri: 'tramline://deployment/dep_1/logs' });
		expect((logs.contents[0] as { text: string }).text).toBe('t [stdout] hi');

		const prompt = await mcp.getPrompt({
			name: 'deploy_repo_with_postgres',
			arguments: { projectId: 'prj_1', repo: 'https://github.com/acme/api' }
		});
		expect(JSON.stringify(prompt.messages)).toContain('${{Postgres.DATABASE_URL}}');
	});

	it('answers Streamable HTTP requests statelessly', async () => {
		const { client } = fakeApi();
		const response = await handleHttpRequest(
			new Request('https://tramline.test/mcp', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					accept: 'application/json, text/event-stream'
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method: 'initialize',
					params: {
						protocolVersion: '2025-06-18',
						capabilities: {},
						clientInfo: { name: 'test', version: '1' }
					}
				})
			}),
			client
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { result: { serverInfo: { name: string } } };
		expect(body.result.serverInfo.name).toBe('tramline');
	});

	it('answers GET and DELETE with 405, having no event stream or session', async () => {
		const { client } = fakeApi();
		for (const method of ['GET', 'DELETE']) {
			const response = await handleHttpRequest(
				new Request('https://tramline.test/mcp', {
					method,
					headers: { accept: 'text/event-stream' }
				}),
				client
			);
			expect(response.status).toBe(405);
			expect(response.headers.get('allow')).toBe('POST');
			expect(response.headers.get('content-type')).toMatch(/^application\/json/);
		}
	});

	it('blocks path traversal IDs on tools, resources, and prompts', async () => {
		const { mcp, call, seen } = await connect();
		const res = await call('get_canvas', { environmentId: '../tokens#' });
		expect(res.isError).toBe(true);
		await expect(
			mcp.readResource({ uri: 'tramline://environment/..%2Ftokens/canvas' })
		).rejects.toThrow(/Invalid environmentId/);
		await expect(
			mcp.getPrompt({
				name: 'deploy_repo_with_postgres',
				arguments: { projectId: 'prj_1', repo: 'file:///etc/passwd' }
			})
		).rejects.toThrow();
		expect(seen).toEqual([]);
	});

	it('searches and reads the documentation', async () => {
		const { call, seen } = await connect();
		await call('search_docs', { query: 'custom domain' });
		await call('read_docs', { slug: 'adapters/hetzner' });
		await call('read_docs');
		expect(seen.map((s) => s.path)).toEqual([
			'/docs/search?q=custom+domain',
			'/docs/pages/adapters/hetzner',
			'/docs'
		]);
		expect(await call('read_docs', { slug: '../secrets' })).toMatchObject({ isError: true });
	});
});
