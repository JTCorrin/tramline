import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RequestEvent } from '@sveltejs/kit';
import { createClient } from '@tramline/client';
import type { TokenScope } from '@tramline/contracts';
import { createTramlineServer } from '@tramline/mcp';
import { describe, expect, it } from 'vitest';
import { db } from '#lib/server/db/index.js';
import { backup, volume } from '#lib/server/db/schema/index.js';
import { changes, environments, projects, services, tokens } from '#lib/server/domain/index.js';
import { grantInstallAdmin, seedCtx } from '#lib/server/testing.js';

/**
 * The MCP server's tools, run against the real API in-process with a real
 * token, so a tool whose endpoint a token can never reach (session-only, or
 * needing a scope no token can have) fails here rather than for every agent.
 * The MCP package's own tests run against a fake API and can't see that.
 */

type Handler = (event: RequestEvent) => Response | Promise<Response>;

/** Every `/api/v1` route, as SvelteKit would match it. */
const routes = Object.entries(
	import.meta.glob<Record<string, Handler>>('../api/v1/**/+server.ts', { eager: true })
)
	.map(([file, handlers]) => ({
		segments: file
			.replace(/^\.\.\/api\/v1\//, '')
			.replace(/\/?\+server\.ts$/, '')
			.split('/'),
		handlers
	}))
	// the catch-all that answers "not found"
	.filter((route) => !route.segments[0]!.startsWith('[...'))
	// static segments win over parameters, as in SvelteKit
	.sort(
		(a, b) =>
			b.segments.filter((s) => !s.startsWith('[')).length -
			a.segments.filter((s) => !s.startsWith('[')).length
	);

function match(pathname: string) {
	const parts = pathname.replace(/^\/api\/v1\/?/, '').split('/');
	for (const route of routes) {
		const rest = route.segments.at(-1)!.startsWith('[...');
		if (rest ? parts.length < route.segments.length : parts.length !== route.segments.length)
			continue;
		const params: Record<string, string> = {};
		const matches = route.segments.every((segment, i) => {
			if (segment.startsWith('[...')) {
				params[segment.slice(4, -1)] = parts.slice(i).map(decodeURIComponent).join('/');
				return true;
			}
			if (segment.startsWith('[')) {
				params[segment.slice(1, -1)] = decodeURIComponent(parts[i]!);
				return true;
			}
			return segment === parts[i];
		});
		if (matches) return { ...route, params };
	}
	return null;
}

/** Requests that reached a route handler, and those that matched none. */
const traffic = { handled: 0, unrouted: [] as string[] };

/** A `fetch` that answers from the route handlers, as a deployed Tramline would. */
const apiFetch: typeof fetch = async (input, init) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	const route = match(url.pathname);
	const handler = route?.handlers[request.method];
	if (!route || !handler) {
		traffic.unrouted.push(`${request.method} ${url.pathname}`);
		return Response.json(
			{ error: { code: 'not_found', message: 'No such route' } },
			{ status: 404 }
		);
	}
	traffic.handled++;
	const event = {
		request,
		url,
		params: route.params,
		locals: { user: null, session: null },
		route: { id: `/api/v1/${route.segments.join('/')}` },
		fetch: apiFetch,
		getClientAddress: () => '127.0.0.1',
		setHeaders: () => {}
	} as unknown as RequestEvent;
	return handler(event);
};

/** An install admin's organization with a project and two services, and an MCP client per token. */
function seed() {
	const ctx = grantInstallAdmin(seedCtx(db));
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const web = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		name: 'web',
		source: { type: 'image', image: 'nginx:1.29' }
	});
	const scratch = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		name: 'scratch',
		source: { type: 'image', image: 'nginx:1.29' }
	});
	// deployed, so discard_changes (which a token without deploy runs first) keeps them
	changes.deploy(ctx, env!.id);
	const ids = { projectId: project.id, environmentId: env!.id, serviceId: web.id };
	// web's volume, with a finished backup to verify and restore
	const vol = db
		.insert(volume)
		.values({ id: `vol_${web.id}`, serviceId: web.id, environmentId: env!.id })
		.returning()
		.get();
	const finished = db
		.insert(backup)
		.values({
			id: `backup_${web.id}`,
			volumeId: vol.id,
			organizationId: ctx.organizationId,
			kind: 'volume',
			trigger: 'manual',
			status: 'succeeded',
			objectKey: 'tramline/test.tar.gz.enc',
			wrappedKey: ctx.secrets.encrypt('a'.repeat(44))
		})
		.returning()
		.get();

	async function connect(scopes: TokenScope[]) {
		const { token } = tokens.create(ctx, { name: scopes.join('+'), scopes, expiresInDays: 30 });
		const client = createClient({
			baseUrl: 'http://tramline.test/api/v1',
			token,
			fetch: apiFetch
		});
		const [a, b] = InMemoryTransport.createLinkedPair();
		await createTramlineServer(client).connect(a);
		const mcp = new Client({ name: 'test', version: '1' });
		await mcp.connect(b);
		return mcp;
	}

	const node = { nodeId: 'node_missing' };
	const service = { serviceId: ids.serviceId, environmentId: ids.environmentId };
	/** Arguments for every tool: real ids where they exist, missing ones where they'd change machines. */
	const args: Record<string, Record<string, unknown>> = {
		list_projects: {},
		list_nodes: {},
		move_services: { ...node, to: 'node_other', dryRun: true },
		list_moves: node,
		restart_node: node,
		resize_node: { ...node, offer: 'e2-standard-4' },
		list_node_sizes: node,
		update_node: { ...node, cordoned: true },
		drain_node: node,
		list_environments: { projectId: ids.projectId },
		create_environment: { projectId: ids.projectId, name: 'staging' },
		get_canvas: { environmentId: ids.environmentId },
		create_service: { projectId: ids.projectId, kind: 'image', image: 'nginx:1.29' },
		search_docs: { query: 'backups' },
		read_docs: { slug: 'adapters/hetzner' },
		list_templates: {},
		add_template: { projectId: ids.projectId, template: 'no-such-template' },
		save_environment_as_template: {
			environmentId: ids.environmentId,
			id: 'shop',
			name: 'Shop',
			tagline: 'A shop'
		},
		get_service_config: service,
		update_service_config: { ...service, patch: { deploy: { replicas: 2 } } },
		list_variables: { environmentId: ids.environmentId },
		set_variables: { ...service, set: { GREETING: 'hello' } },
		get_staged_changes: { environmentId: ids.environmentId },
		deploy: { environmentId: ids.environmentId },
		discard_changes: { environmentId: ids.environmentId },
		redeploy: { deploymentId: 'dep_missing' },
		get_bucket: service,
		list_bucket_objects: service,
		upload_bucket_object: { ...service, key: 'a.txt', text: 'hi' },
		delete_bucket_objects: { ...service, keys: ['a.txt'] },
		delete_service: { serviceId: scratch.id, confirm: 'scratch' },
		list_backups: service,
		back_up_now: { volumeId: vol.id },
		verify_backup: { backupId: finished.id },
		set_backup_schedule: { volumeId: vol.id, schedule: 'daily', retention: 3 },
		restore_backup: { ...service, backupId: finished.id, confirm: 'web' },
		list_domains: service,
		add_domain: { ...service, hostname: 'shop.example.com', route: 'direct' },
		verify_domain: { domainId: 'dom_missing' },
		remove_domain: { domainId: 'dom_missing' },
		list_deployments: service,
		get_deployment: { deploymentId: 'dep_missing' },
		get_deployment_logs: { deploymentId: 'dep_missing' }
	};

	/** The tools the token's caller isn't allowed to use, with why. */
	async function refused(scopes: TokenScope[]) {
		const mcp = await connect(scopes);
		const { tools } = await mcp.listTools();
		expect(tools.map((t) => t.name).filter((name) => !(name in args))).toEqual([]);
		const out: Record<string, string> = {};
		// a tool that stops before the API (its own validation, a missing route) proves nothing
		const unreached: string[] = [];
		traffic.unrouted = [];
		for (const tool of tools) {
			const before = traffic.handled;
			const result = (await mcp.callTool({ name: tool.name, arguments: args[tool.name] })) as {
				content: { text: string }[];
				isError?: boolean;
			};
			const text = result.content[0]?.text ?? '';
			if (
				result.isError &&
				/API tokens cannot do this|This token needs the \w+ scope|Only this install's admins/.test(
					text
				)
			) {
				out[tool.name] = text;
			}
			if (traffic.handled === before) unreached.push(`${tool.name}: ${text}`);
		}
		expect(unreached).toEqual([]);
		expect(traffic.unrouted).toEqual([]);
		return out;
	}

	return { refused };
}

/** Tools that change what runs, or data, at once: a token needs the deploy scope. */
const DEPLOY_TOOLS = [
	'deploy',
	'redeploy',
	'delete_service',
	'remove_domain',
	'upload_bucket_object',
	'delete_bucket_objects',
	'restore_backup'
];

/** Tools that work on the install's machines: a token needs the admin scope. */
const NODE_TOOLS = [
	'move_services',
	'list_moves',
	'restart_node',
	'resize_node',
	'list_node_sizes',
	'update_node',
	'drain_node'
];

const needs = (scope: string, tools: string[]) =>
	Object.fromEntries(tools.map((tool) => [tool, `This token needs the ${scope} scope`]));

describe('MCP tools against the real API', () => {
	it('can all be used by an install admin’s token with every scope', async () => {
		expect(await seed().refused(['read', 'write', 'deploy', 'admin'])).toEqual({});
	});

	it('need the admin scope for nodes, and nothing more for the rest', async () => {
		expect(await seed().refused(['read', 'write', 'deploy'])).toEqual(needs('admin', NODE_TOOLS));
	});

	it('need the deploy scope to change what runs or replace data', async () => {
		expect(await seed().refused(['read', 'write'])).toEqual({
			...needs('deploy', DEPLOY_TOOLS),
			...needs('admin', NODE_TOOLS)
		});
	});
});
