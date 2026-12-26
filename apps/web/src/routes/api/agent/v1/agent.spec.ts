import { spawnSync } from 'node:child_process';
import { db } from '#lib/server/db/index.js';
import { readLogs } from '#lib/server/nodes/logs.js';
import { reconcile } from '#lib/server/nodes/reconciler.js';
import { ensureLocalNode } from '#lib/server/nodes/registry.js';
import { settings } from '#lib/server/settings.server.js';
import { grantInstallAdmin, seedCtx } from '#lib/server/testing.js';
import type { RequestEvent } from '@sveltejs/kit';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as deployRoute from '../../v1/environments/[id]/deploy/+server';
import * as environmentsRoute from '../../v1/environments/+server';
import * as deploymentRoute from '../../v1/deployments/[id]/+server';
import * as logsStream from '../../v1/deployments/[id]/logs/+server';
import * as redeployRoute from '../../v1/deployments/[id]/redeploy/+server';
import * as removeRoute from '../../v1/deployments/[id]/remove/+server';
import * as nodesRoute from '../../v1/nodes/+server';
import * as tokenRoute from '../../v1/nodes/[id]/token/+server';
import * as projectsRoute from '../../v1/projects/+server';
import * as configRoute from '../../v1/services/[id]/config/+server';
import * as servicesRoute from '../../v1/services/+server';
import * as desiredRoute from './desired/+server';
import * as helloRoute from './hello/+server';
import * as joinRoute from './join/+server';
import * as installRoute from '../../../install.sh/+server';
import * as logsRoute from './logs/+server';
import * as accessRoute from './access/+server';
import * as trafficRoute from '../../v1/services/[id]/traffic/+server';
import { schema } from '#lib/server/db/index.js';
import { and, eq } from 'drizzle-orm';
import * as reportRoute from './report/+server';

type Handler = (event: never) => Response | Promise<Response>;

async function call(
	handler: Handler,
	options: {
		path: string;
		method?: string;
		body?: unknown;
		params?: Record<string, string>;
		token?: string;
		user?: ReturnType<typeof seedCtx>;
		signal?: AbortSignal;
	}
) {
	const url = new URL(`http://localhost${options.path}`);
	const request = new Request(url, {
		method: options.method ?? 'GET',
		signal: options.signal,
		headers: {
			'content-type': 'application/json',
			...(options.token ? { authorization: `Bearer ${options.token}` } : {})
		},
		body: options.body === undefined ? undefined : JSON.stringify(options.body)
	});
	const locals = options.user
		? {
				user: { id: options.user.userId },
				session: { activeOrganizationId: options.user.organizationId }
			}
		: { user: null, session: null };
	const response = await handler({
		request,
		url,
		params: options.params ?? {},
		locals
	} as unknown as RequestEvent as never);
	const json = response.headers.get('content-type')?.includes('json')
		? await response.json()
		: null;
	return { status: response.status, body: json, response };
}

const hello = {
	protocol: 1,
	agentVersion: 'test',
	hostname: 'box',
	os: 'linux',
	arch: 'arm64',
	cpus: 2,
	memoryMb: 2048,
	docker: { version: '27.0.0' }
};

/** A user with a deployed whoami service and an online local node. */
async function deployed() {
	const user = seedCtx(db);
	const { node, tokenFile } = ensureLocalNode(db, settings.dataDir);
	const token = readFileSync(tokenFile, 'utf8').trim();
	await call(helloRoute.POST as Handler, {
		path: '/api/agent/v1/hello',
		method: 'POST',
		body: hello,
		token
	});

	const project = (
		await call(projectsRoute.POST as Handler, {
			path: '/api/v1/projects',
			method: 'POST',
			body: { name: 'Live' },
			user
		})
	).body;
	const [env] = (
		await call(environmentsRoute.GET as Handler, {
			path: `/api/v1/environments?projectId=${project.id}`,
			user
		})
	).body;
	const svc = (
		await call(servicesRoute.POST as Handler, {
			path: '/api/v1/services',
			method: 'POST',
			user,
			body: {
				projectId: project.id,
				kind: 'image',
				source: { type: 'image', image: 'traefik/whoami' }
			}
		})
	).body;
	// straight to running containers; scanning is covered with the reconciler
	await call(configRoute.PATCH as Handler, {
		path: `/api/v1/services/${svc.id}/config?environmentId=${env.id}`,
		method: 'PATCH',
		params: { id: svc.id },
		user,
		body: { build: { scan: 'off' } }
	});
	const [dep] = (
		await call(deployRoute.POST as Handler, {
			path: `/api/v1/environments/${env.id}/deploy`,
			method: 'POST',
			params: { id: env.id },
			user
		})
	).body;
	// deploying wakes the reconciler, which schedules the deployment onto this node
	reconcile(db, settings);
	await call(reportRoute.POST as Handler, {
		path: '/api/agent/v1/report',
		method: 'POST',
		token,
		body: { revision: null, containers: [] }
	});
	return { user, node, token, dep };
}

describe('agent API', () => {
	it('rejects unknown tokens', async () => {
		const res = await call(helloRoute.POST as Handler, {
			path: '/api/agent/v1/hello',
			method: 'POST',
			body: hello,
			token: 'nope'
		});
		expect(res).toMatchObject({ status: 401, body: { error: { message: 'Unknown agent token' } } });
		expect(
			(await call(desiredRoute.GET as Handler, { path: '/api/agent/v1/desired' })).status
		).toBe(401);
	});

	it('serves desired state, accepts reports and drives the deployment live', async () => {
		const { user, token, dep } = await deployed();

		const desired = await call(desiredRoute.GET as Handler, {
			path: '/api/agent/v1/desired',
			token
		});
		expect(desired.status).toBe(200);
		const mine = desired.body.containers.filter(
			(c: { deploymentId: string }) => c.deploymentId === dep.id
		);
		expect(mine).toHaveLength(1);

		const reported = await call(reportRoute.POST as Handler, {
			path: '/api/agent/v1/report',
			method: 'POST',
			token,
			body: {
				revision: desired.body.revision,
				containers: [
					{
						name: mine[0].name,
						deploymentId: dep.id,
						replica: 0,
						state: 'running',
						healthy: null,
						exitCode: null,
						restartCount: 0,
						error: null,
						startedAt: new Date(Date.now() - 60_000).toISOString()
					}
				]
			}
		});
		expect(reported.status).toBe(204);
		expect(
			(
				await call(deploymentRoute.GET as Handler, {
					path: `/api/v1/deployments/${dep.id}`,
					params: { id: dep.id },
					user
				})
			).body.status
		).toBe('active');

		const nodes = (await call(nodesRoute.GET as Handler, { path: '/api/v1/nodes', user })).body;
		expect(nodes).toEqual([
			expect.objectContaining({
				name: 'local',
				status: 'online',
				dockerVersion: '27.0.0',
				// for install admins
				hostname: null
			})
		]);
	});

	it('long-polls until the desired state changes', async () => {
		const { user, token, dep } = await deployed();
		const { body: current } = await call(desiredRoute.GET as Handler, {
			path: '/api/agent/v1/desired',
			token
		});

		const started = Date.now();
		const pending = call(desiredRoute.GET as Handler, {
			path: `/api/agent/v1/desired?revision=${current.revision}`,
			token
		});
		await new Promise((r) => setTimeout(r, 50));
		await call(removeRoute.POST as Handler, {
			path: `/api/v1/deployments/${dep.id}/remove`,
			method: 'POST',
			params: { id: dep.id },
			user
		});
		const next = await pending;
		expect(next.status).toBe(200);
		expect(next.body.revision).not.toBe(current.revision);
		expect(Date.now() - started).toBeLessThan(5_000);

		// an aborted long-poll returns without waiting for the timeout
		const abort = new AbortController();
		const idle = call(desiredRoute.GET as Handler, {
			path: `/api/agent/v1/desired?revision=${next.body.revision}`,
			token,
			signal: abort.signal
		});
		abort.abort();
		expect((await idle).status).toBe(204);
	});

	it('ends a long-poll whose token was replaced while it waited', async () => {
		const { user, token, node } = await deployed();
		const { body: current } = await call(desiredRoute.GET as Handler, {
			path: '/api/agent/v1/desired',
			token
		});
		const pending = call(desiredRoute.GET as Handler, {
			path: `/api/agent/v1/desired?revision=${current.revision}`,
			token
		});
		await new Promise((r) => setTimeout(r, 50));
		const replaced = await call(tokenRoute.POST as Handler, {
			path: `/api/v1/nodes/${node.id}/token`,
			method: 'POST',
			params: { id: node.id },
			user: grantInstallAdmin(user)
		});
		expect(replaced).toMatchObject({ status: 201, body: { name: 'local', join: null } });
		expect((await pending).status).toBe(401);
		// the local agent finds its new token where it reads it
		const fresh = readFileSync(`${settings.dataDir}/local-agent.token`, 'utf8').trim();
		expect(
			(await call(desiredRoute.GET as Handler, { path: '/api/agent/v1/desired', token: fresh }))
				.status
		).toBe(200);
	});

	it('stores logs only for deployments on the reporting node and streams them', async () => {
		const { user, token, dep } = await deployed();

		const lines = [
			{
				deploymentId: dep.id,
				ts: '2026-10-23T10:00:00.000Z',
				stream: 'stdout',
				line: 'listening on :80'
			},
			{
				deploymentId: dep.id,
				ts: '2026-10-23T10:00:00.000Z',
				stream: 'system',
				line: 'forged system line'
			},
			{
				deploymentId: 'dep_someone_else',
				ts: '2026-10-23T10:00:00.000Z',
				stream: 'stdout',
				line: 'nope'
			}
		];
		expect(
			(
				await call(logsRoute.POST as Handler, {
					path: '/api/agent/v1/logs',
					method: 'POST',
					token,
					body: { lines }
				})
			).status
		).toBe(204);
		const stored = readLogs(settings.dataDir, dep.id).map((l) => l.line);
		expect(stored).toContain('listening on :80');
		expect(stored).not.toContain('forged system line');
		expect(readLogs(settings.dataDir, 'dep_someone_else')).toEqual([]);

		const abort = new AbortController();
		const { response } = await call(logsStream.GET as Handler, {
			path: `/api/v1/deployments/${dep.id}/logs`,
			params: { id: dep.id },
			user,
			signal: abort.signal
		});
		const reader = response.body!.getReader();
		let text = '';
		while (!text.includes('event: ready'))
			text += new TextDecoder().decode((await reader.read()).value);
		expect(text).toContain('listening on :80');
		abort.abort();

		expect(
			(
				await call(logsStream.GET as Handler, {
					path: `/api/v1/deployments/${dep.id}/logs`,
					params: { id: dep.id },
					user: seedCtx(db)
				})
			).status
		).toBe(404);
	});

	it('records traffic for the service a host belongs to, for its owners to see', async () => {
		const { user, token, dep } = await deployed();
		const host = `traffic-${dep.id}.localhost`.toLowerCase();
		db.update(schema.serviceInstance)
			.set({ domain: host })
			.where(
				and(
					eq(schema.serviceInstance.serviceId, dep.serviceId),
					eq(schema.serviceInstance.environmentId, dep.environmentId)
				)
			)
			.run();
		const entry = {
			kind: 'http',
			ts: new Date().toISOString(),
			host,
			method: 'GET',
			path: '/.git/config',
			status: 404,
			durationMs: 1.5,
			bytes: 10,
			client: '198.51.100.7',
			userAgent: 'scanner',
			tunnel: false
		};
		expect(
			(
				await call(accessRoute.POST as Handler, {
					path: '/api/agent/v1/access',
					method: 'POST',
					token,
					body: { entries: [entry, { ...entry, host: 'nobody.localhost' }] }
				})
			).status
		).toBe(204);
		expect(
			(
				await call(accessRoute.POST as Handler, {
					path: '/api/agent/v1/access',
					method: 'POST',
					token,
					body: { entries: [{ ...entry, kind: 'smtp' }] }
				})
			).status
		).toBe(422);

		const seen = await call(trafficRoute.GET as Handler, {
			path: `/api/v1/services/${dep.serviceId}/traffic?environmentId=${dep.environmentId}&status=4xx`,
			params: { id: dep.serviceId },
			user
		});
		expect(seen.status).toBe(200);
		expect(seen.body.total).toBe(1);
		expect(seen.body.entries[0]).toMatchObject({ path: '/.git/config', client: '198.51.100.7' });
	});

	it('redeploys and removes through the API', async () => {
		const { user, dep } = await deployed();
		const copy = await call(redeployRoute.POST as Handler, {
			path: `/api/v1/deployments/${dep.id}/redeploy`,
			method: 'POST',
			params: { id: dep.id },
			user
		});
		expect(copy).toMatchObject({
			status: 201,
			body: { status: 'queued', source: 'traefik/whoami' }
		});
		expect(copy.body.id).not.toBe(dep.id);
		const removed = await call(removeRoute.POST as Handler, {
			path: `/api/v1/deployments/${copy.body.id}/remove`,
			method: 'POST',
			params: { id: copy.body.id },
			user
		});
		expect(removed.body.status).toBe('removed');
	});

	it('enrolls a machine with a one-time join token from an admin', async () => {
		const admin = grantInstallAdmin(seedCtx(db));
		const other = seedCtx(db);
		{
			const refused = await call(nodesRoute.POST as Handler, {
				path: '/api/v1/nodes',
				method: 'POST',
				body: { name: 'refused' },
				user: other
			});
			expect(refused.status).toBe(403);

			const created = await call(nodesRoute.POST as Handler, {
				path: '/api/v1/nodes',
				method: 'POST',
				body: { name: 'box-2', cordoned: true },
				user: admin
			});
			expect(created.status).toBe(201);
			expect(created.body.command).toContain('/install.sh');

			const join = (token: string) =>
				call(joinRoute.POST as Handler, {
					path: '/api/agent/v1/join',
					method: 'POST',
					body: { token, hello }
				});
			const joined = await join(created.body.token);
			expect(joined.status).toBe(201);
			expect(joined.body).toMatchObject({
				name: 'box-2',
				token: expect.stringMatching(/^tlnode_/)
			});
			expect((await join(created.body.token)).status).toBe(401);

			// the new node token works for the agent API
			const greeted = await call(helloRoute.POST as Handler, {
				path: '/api/agent/v1/hello',
				method: 'POST',
				body: hello,
				token: joined.body.token
			});
			expect(greeted.body).toMatchObject({ name: 'box-2' });
		}
	});

	it('serves the install script as plain text', async () => {
		const { response } = await call(installRoute.GET as Handler, { path: '/install.sh' });
		expect(response.headers.get('content-type')).toContain('text/plain');
		const script = await response.text();
		expect(script).toMatch(/^#!\/bin\/sh/);
		expect(script).toContain('--cap-drop ALL');
		expect(script).toContain('TRAMLINE_JOIN_TOKEN');
		// Ubuntu 23.10+ blocks the user namespaces rootless BuildKit (builds and scans) needs
		expect(script).toContain('kernel.apparmor_restrict_unprivileged_userns = 0');
		// it's POSIX sh, as dash (Debian's and Ubuntu's sh) runs it
		const checked = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
		expect(checked.stderr).toBe('');
		expect(checked.status).toBe(0);
	});

	it('enrolls a machine again with --replace, keeping its mesh endpoint', async () => {
		const script = await (
			await call(installRoute.GET as Handler, { path: '/install.sh' })
		).response.text();
		// a docker that has an agent running, and records what it's asked
		const dir = mkdtempSync(path.join(tmpdir(), 'tl-install-'));
		const log = path.join(dir, 'calls');
		writeFileSync(
			path.join(dir, 'docker'),
			[
				'#!/bin/sh',
				`echo "$*" >> ${log}`,
				'case "$*" in',
				'  *Config.Env*) echo TRAMLINE_MESH_ENDPOINT=203.0.113.5:51820 ;;',
				'  *State.Running*) echo true ;;',
				"  logs*) echo '[agent] joined as node box' ;;",
				'esac'
			].join('\n'),
			{ mode: 0o755 }
		);
		const run = (...args: string[]) =>
			spawnSync(
				'sh',
				['-s', '--', '--url', 'http://tramline.test', '--token', 'tljoin_x', ...args],
				{
					input: script,
					encoding: 'utf8',
					env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }
				}
			);

		// without it, an agent already there is left alone
		const refused = run();
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain('add --replace');

		writeFileSync(log, '');
		const replaced = run('--replace');
		expect(replaced.stdout).toContain('tramline: joined as node box');
		const calls = readFileSync(log, 'utf8').split('\n');
		const at = (prefix: string) => calls.findIndex((c) => c.startsWith(prefix));
		// the old agent and its volume (old token, old WireGuard key) go, then the new one starts
		expect(at('rm -f tramline-agent')).toBeGreaterThan(-1);
		expect(at('volume rm tramline-agent')).toBeGreaterThan(at('rm -f tramline-agent'));
		expect(at('run -d')).toBeGreaterThan(at('volume rm tramline-agent'));
		expect(calls[at('run -d')]).toContain('TRAMLINE_MESH_ENDPOINT=203.0.113.5:51820');
		expect(calls[at('run -d')]).toContain('TRAMLINE_JOIN_TOKEN=tljoin_x');
	});
});
