import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deployment, githubApp, githubInstallation, member } from '../db/schema';
import * as changes from '../domain/changes';
import * as environments from '../domain/environments';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import * as variables from '../domain/variables';
import { grantInstallAdmin, seedCtx, testSecrets, testSettings } from '../testing';
import {
	appJwt,
	branchHead,
	changedFiles,
	GitHubError,
	githubFullName,
	installationRepos,
	verifySignature
} from './api';
import {
	attachBuildTokens,
	completeManifest,
	connectInstallation,
	disconnectInstallation,
	installationToken,
	matchInstallation,
	manifestForm,
	repos,
	resetTokenCache,
	status,
	tokenForSource
} from './app';
import { ANONYMOUS_POLL_MS, pollRepositories, REPEAT_LOG_MS, resetPollState } from './poll';
import { handlePush } from './push';
import { eq } from 'drizzle-orm';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

/** A stand-in for api.github.com: routes are `METHOD /path` → response. */
function github(routes: Record<string, (init?: RequestInit) => Response | Promise<Response>>) {
	return vi.fn<typeof fetch>(async (input, init) => {
		const url = new URL(String(input));
		const key = `${init?.method ?? 'GET'} ${url.pathname}${url.search}`;
		const route = routes[key] ?? routes[`${init?.method ?? 'GET'} ${url.pathname}`];
		if (!route) return Response.json({ message: `no route ${key}` }, { status: 404 });
		return route(init);
	});
}

function seedApp(ctx = seedCtx()) {
	ctx.db
		.insert(githubApp)
		.values({
			id: '42',
			slug: 'tramline-abc',
			name: 'Tramline abc',
			htmlUrl: 'https://github.com/apps/tramline-abc',
			owner: 'acme',
			clientId: 'Iv1.x',
			clientSecret: testSecrets.encrypt('client-secret'),
			privateKey: testSecrets.encrypt(PEM),
			webhookSecret: testSecrets.encrypt('hook-secret')
		})
		.run();
	return ctx;
}

const tokenRoute = () =>
	Response.json({
		token: 'ghs_install',
		expires_at: new Date(Date.now() + 3_600_000).toISOString()
	});

beforeEach(() => {
	resetTokenCache();
	resetPollState();
});

describe('GitHub API client', () => {
	it('signs app JWTs with RS256 that GitHub can verify', () => {
		const jwt = appJwt('42', PEM, 1_000_000_000_000);
		const [header, payload, signature] = jwt.split('.') as [string, string, string];
		expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
			alg: 'RS256',
			typ: 'JWT'
		});
		expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
			iat: 1_000_000_000 - 60,
			exp: 1_000_000_000 + 540,
			iss: '42'
		});
		const valid = createVerify('RSA-SHA256')
			.update(`${header}.${payload}`)
			.verify(publicKey, Buffer.from(signature, 'base64url'));
		expect(valid).toBe(true);
	});

	it('verifies webhook signatures in constant time', () => {
		const sign = (body: string, secret = 'hook-secret') =>
			`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
		expect(verifySignature('hook-secret', '{"a":1}', sign('{"a":1}'))).toBe(true);
		expect(verifySignature('hook-secret', '{"a":2}', sign('{"a":1}'))).toBe(false);
		expect(verifySignature('hook-secret', '{"a":1}', sign('{"a":1}', 'other'))).toBe(false);
		expect(verifySignature('hook-secret', '{}', null)).toBe(false);
		expect(verifySignature('hook-secret', '{}', 'sha256=short')).toBe(false);
	});

	it('normalises GitHub repository URLs', () => {
		expect(githubFullName('https://github.com/Acme/API.git')).toBe('acme/api');
		expect(githubFullName('https://github.com/acme/api/')).toBe('acme/api');
		expect(githubFullName('https://gitlab.com/acme/api')).toBeNull();
		expect(githubFullName('not a url')).toBeNull();
		expect(githubFullName('https://github.com/acme')).toBeNull();
	});

	it('reads branch heads as bare SHAs and honours ETags', async () => {
		const fetcher = github({
			'GET /repos/acme/api/commits/main': (init) => {
				const headers = init?.headers as Record<string, string>;
				if (headers['if-none-match'] === '"e1"') return new Response(null, { status: 304 });
				expect(headers.accept).toBe('application/vnd.github.sha');
				return new Response(`${SHA_A}\n`, { headers: { etag: '"e1"' } });
			}
		});
		expect(await branchHead('acme/api', 'main', { fetcher })).toEqual({
			changed: true,
			sha: SHA_A,
			etag: '"e1"'
		});
		expect(await branchHead('acme/api', 'main', { fetcher, etag: '"e1"' })).toEqual({
			changed: false,
			sha: null,
			etag: '"e1"'
		});
	});

	it('pages through installation repositories and lists changed files', async () => {
		const page = (n: number, count: number) =>
			Array.from({ length: count }, (_, i) => ({
				full_name: `acme/r${n}-${i}`,
				private: true,
				default_branch: 'main',
				html_url: 'x'
			}));
		const fetcher = github({
			'GET /installation/repositories?per_page=100&page=1': () =>
				Response.json({ repositories: page(1, 100) }),
			'GET /installation/repositories?per_page=100&page=2': () =>
				Response.json({ repositories: page(2, 3) }),
			[`GET /repos/acme/api/compare/${SHA_A}...${SHA_B}`]: () =>
				Response.json({ files: [{ filename: 'web/a.ts' }] })
		});
		expect(await installationRepos('t', fetcher)).toHaveLength(103);
		expect(await changedFiles('acme/api', SHA_A, SHA_B, { fetcher })).toEqual(['web/a.ts']);
	});

	it('raises GitHub errors with their message', async () => {
		const fetcher = github({
			'GET /repos/acme/api/commits/main': () =>
				Response.json({ message: 'Bad credentials' }, { status: 401 })
		});
		await expect(branchHead('acme/api', 'main', { fetcher })).rejects.toEqual(
			new GitHubError(401, 'Bad credentials')
		);
	});
});

describe('GitHub App', () => {
	it('builds a manifest with webhooks only when GitHub can reach the install', () => {
		const ctx = grantInstallAdmin(seedCtx());
		const local = manifestForm(ctx, testSettings, 'st', null);
		expect(local.action).toBe('https://github.com/settings/apps/new?state=st');
		const manifest = JSON.parse(local.manifest);
		expect(manifest).toMatchObject({
			redirect_url: 'http://localhost:5173/api/github/manifest',
			setup_url: 'http://localhost:5173/api/github/setup',
			callback_urls: ['http://localhost:5173/api/github/callback'],
			request_oauth_on_install: true,
			public: false,
			default_permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' },
			default_events: []
		});
		expect(manifest).not.toHaveProperty('hook_attributes');

		const hosted = manifestForm(
			ctx,
			{ ...testSettings, publicUrl: 'https://tramline.example.com' },
			'st',
			'acme-inc'
		);
		expect(hosted.action).toBe(
			'https://github.com/organizations/acme-inc/settings/apps/new?state=st'
		);
		expect(JSON.parse(hosted.manifest)).toMatchObject({
			hook_attributes: { url: 'https://tramline.example.com/api/github/webhook', active: true },
			default_events: ['push', 'pull_request']
		});

		expect(() => manifestForm(ctx, { ...testSettings, publicUrl: null }, 's')).toThrow(
			'Set TRAMLINE_URL'
		);
	});

	it('requires an install admin to create the app, and an org manager to connect installations', async () => {
		const ctx = seedCtx();
		// an org owner who is not an install admin cannot create the install-wide GitHub App
		expect(() => manifestForm(ctx, testSettings, 's')).toThrow("Only this install's admins");
		await expect(completeManifest(ctx, 'code-1')).rejects.toThrow("Only this install's admins");
		expect(status(ctx, testSettings)).toMatchObject({ canManage: true, canCreateApp: false });

		grantInstallAdmin(ctx);
		expect(status(ctx, testSettings)).toMatchObject({ canManage: true, canCreateApp: true });

		// a plain org member cannot manage installations
		ctx.db.update(member).set({ role: 'member' }).where(eq(member.userId, ctx.userId)).run();
		expect(status(ctx, testSettings).canManage).toBe(false);
		expect(() => disconnectInstallation(ctx, '99')).toThrow('Only organization owners and admins');
	});

	it('stores the converted app with its secrets encrypted, once', async () => {
		const ctx = grantInstallAdmin(seedCtx());
		const fetcher = github({
			'POST /app-manifests/code-1/conversions': () =>
				Response.json({
					id: 7,
					slug: 'tramline-xyz',
					name: 'Tramline xyz',
					html_url: 'https://github.com/apps/tramline-xyz',
					owner: { login: 'acme' },
					client_id: 'Iv1.abc',
					client_secret: 'shh',
					pem: PEM,
					webhook_secret: null
				})
		});
		expect(await completeManifest(ctx, 'code-1', fetcher)).toEqual({ slug: 'tramline-xyz' });
		const row = ctx.db.select().from(githubApp).get()!;
		expect(row.clientSecret).not.toContain('shh');
		expect(testSecrets.decrypt(row.privateKey)).toBe(PEM);
		// no webhooks requested, but a secret is generated so nothing verifies by accident
		expect(testSecrets.decrypt(row.webhookSecret)).toMatch(/^[0-9a-f]{64}$/);
		await expect(completeManifest(ctx, 'code-1', fetcher)).rejects.toThrow('already exists');
		expect(status(ctx, testSettings).app).toEqual({
			name: 'Tramline xyz',
			slug: 'tramline-xyz',
			htmlUrl: 'https://github.com/apps/tramline-xyz'
		});
	});

	/** GitHub, as seen by a person who can access `accessible` installations. */
	const installerGitHub = (accessible: number[]) =>
		github({
			'GET /app/installations/99': (init) => {
				expect((init?.headers as Record<string, string>).authorization).toMatch(/^Bearer ey/);
				return Response.json({
					id: 99,
					account: { login: 'acme', type: 'Organization' },
					html_url: 'https://github.com/settings/installations/99'
				});
			},
			'POST /login/oauth/access_token': (init) => {
				expect(JSON.parse(String(init?.body))).toMatchObject({ code: 'code-1' });
				return Response.json({ access_token: 'ghu_person' });
			},
			'GET /user/installations': (init) => {
				expect((init?.headers as Record<string, string>).authorization).toBe('Bearer ghu_person');
				return Response.json({ installations: accessible.map((id) => ({ id })) });
			}
		});

	it('connects installations to one organization only', async () => {
		const ctx = seedApp();
		const other = seedCtx(ctx.db);
		const fetcher = installerGitHub([99]);
		await connectInstallation(ctx, '99', 'code-1', fetcher);
		expect(status(ctx, testSettings).installations).toEqual([
			{
				id: '99',
				account: 'acme',
				accountType: 'Organization',
				htmlUrl: 'https://github.com/settings/installations/99'
			}
		]);
		await expect(connectInstallation(other, '99', 'code-1', fetcher)).rejects.toThrow(
			'another organization'
		);
		expect(() => disconnectInstallation(other, '99')).toThrow('Installation not found');
		// minting a token and disconnecting evicts the cached token
		const tokenFetcher = github({ 'POST /app/installations/99/access_tokens': tokenRoute });
		expect(
			await installationToken(ctx.db, testSecrets, '99', tokenFetcher, Date.now(), 'api')
		).toBe('ghs_install');
		disconnectInstallation(ctx, '99');
		expect(status(ctx, testSettings).installations).toEqual([]);
		await installationToken(ctx.db, testSecrets, '99', tokenFetcher, Date.now(), 'api');
		expect(tokenFetcher).toHaveBeenCalledTimes(2);
	});

	it('only connects an installation the person connecting it can access on GitHub', async () => {
		const ctx = seedApp();
		// a valid installation of Tramline's app, on an account this person can't reach
		await expect(connectInstallation(ctx, '99', 'code-1', installerGitHub([7]))).rejects.toThrow(
			'cannot access that installation'
		);
		expect(status(ctx, testSettings).installations).toEqual([]);

		const refused = github({
			'POST /login/oauth/access_token': () =>
				Response.json({ error_description: 'The code passed is incorrect or expired.' })
		});
		await expect(connectInstallation(ctx, '99', 'stale', refused)).rejects.toThrow(
			'incorrect or expired'
		);
	});

	it('mints installation tokens and reuses them until shortly before expiry', async () => {
		const ctx = seedApp();
		const fetcher = github({ 'POST /app/installations/99/access_tokens': tokenRoute });
		expect(await installationToken(ctx.db, testSecrets, '99', fetcher)).toBe('ghs_install');
		await installationToken(ctx.db, testSecrets, '99', fetcher);
		expect(fetcher).toHaveBeenCalledTimes(1);
		// within ten minutes of expiry it fetches a fresh one
		await installationToken(ctx.db, testSecrets, '99', fetcher, Date.now() + 55 * 60_000);
		expect(fetcher).toHaveBeenCalledTimes(2);

		const org = ctx.organizationId;
		const repo = (url: string) =>
			({ type: 'repo', repo: url, branch: 'main', rootDirectory: '/' }) as const;
		expect(
			await tokenForSource(ctx.db, testSecrets, { type: 'image', image: 'x' }, org, fetcher)
		).toBeNull();
		expect(
			await tokenForSource(ctx.db, testSecrets, repo('https://github.com/acme/api'), org, fetcher)
		).toBeNull();
	});

	it('finds the installation for repositories added by URL, within the same organization only', async () => {
		const ctx = seedApp();
		const other = seedCtx(ctx.db);
		ctx.db
			.insert(githubInstallation)
			.values({
				id: '99',
				organizationId: ctx.organizationId,
				account: 'Acme',
				accountType: 'Organization',
				htmlUrl: 'x'
			})
			.run();
		const fetcher = github({ 'POST /app/installations/99/access_tokens': tokenRoute });
		const source = {
			type: 'repo',
			repo: 'https://github.com/acme/private',
			branch: 'main',
			rootDirectory: '/'
		} as const;
		expect(matchInstallation(ctx.db, ctx.organizationId, source.repo)).toBe('99');
		expect(await tokenForSource(ctx.db, testSecrets, source, ctx.organizationId, fetcher)).toBe(
			'ghs_install'
		);
		// another organization can't borrow it
		expect(matchInstallation(ctx.db, other.organizationId, source.repo)).toBeNull();
		expect(
			await tokenForSource(ctx.db, testSecrets, source, other.organizationId, fetcher)
		).toBeNull();
		expect(
			matchInstallation(ctx.db, ctx.organizationId, 'https://github.com/someone-else/repo')
		).toBeNull();
	});

	it('lists repositories across the organization’s installations', async () => {
		const ctx = seedApp();
		ctx.db
			.insert(githubInstallation)
			.values({
				id: '99',
				organizationId: ctx.organizationId,
				account: 'acme',
				accountType: 'Organization',
				htmlUrl: 'x'
			})
			.run();
		const fetcher = github({
			'POST /app/installations/99/access_tokens': tokenRoute,
			'GET /installation/repositories?per_page=100&page=1': () =>
				Response.json({
					repositories: [
						{
							full_name: 'acme/web',
							private: true,
							default_branch: 'trunk',
							html_url: 'https://github.com/acme/web'
						}
					]
				})
		});
		expect(await repos(ctx, fetcher)).toEqual([
			{
				installationId: '99',
				fullName: 'acme/web',
				private: true,
				defaultBranch: 'trunk',
				url: 'https://github.com/acme/web'
			}
		]);
	});
});

/** A project with a repo service deployed once at `commit`. */
function deployedRepo(
	options: {
		rootDirectory?: string;
		installationId?: string | null;
		autoDeploy?: boolean;
		commit?: string | null;
		watchPaths?: string[];
	} = {}
) {
	const ctx = seedApp();
	if (options.installationId) {
		// the organization connected this installation
		ctx.db
			.insert(githubInstallation)
			.values({
				id: options.installationId,
				organizationId: ctx.organizationId,
				account: 'Acme',
				accountType: 'Organization',
				htmlUrl: 'https://github.com/organizations/Acme/settings/installations/99'
			})
			.onConflictDoNothing()
			.run();
	}
	const project = projects.create(ctx, { name: 'Shop' });
	const [env] = environments.list(ctx, project.id);
	const svc = services.create(ctx, {
		projectId: project.id,
		kind: 'repo',
		source: {
			type: 'repo',
			repo: 'https://github.com/Acme/API.git',
			branch: 'main',
			rootDirectory: options.rootDirectory ?? '/',
			installationId: options.installationId ?? null,
			autoDeploy: options.autoDeploy
		}
	});
	variables.stage(ctx, {
		environmentId: env!.id,
		serviceId: svc.id,
		set: { MODE: 'live' },
		unset: []
	});
	if (options.watchPaths) {
		services.stageConfig(ctx, svc.id, env!.id, { build: { watchPaths: options.watchPaths } });
	}
	const [first] = changes.deploy(ctx, env!.id);
	if (options.commit !== null) {
		ctx.db
			.update(deployment)
			.set({ commit: options.commit ?? SHA_A })
			.where(eq(deployment.id, first!.id))
			.run();
	}
	const deployments = () =>
		ctx.db.select().from(deployment).where(eq(deployment.serviceId, svc.id)).all();
	return { ctx, env: env!, svc, deployments };
}

const push = (overrides: Partial<Parameters<typeof handlePush>[3]> = {}) => ({
	ref: 'refs/heads/main',
	after: SHA_B,
	repository: { full_name: 'acme/api' },
	installation: { id: 99 },
	commits: [{ modified: ['src/index.js'] }],
	pusher: { name: 'octocat' },
	...overrides
});

describe('deploy on push', () => {
	it('deploys the pushed commit with the deployed config and variables, not staged edits', () => {
		const { ctx, env, svc, deployments } = deployedRepo({ installationId: '99' });
		variables.stage(ctx, {
			environmentId: env.id,
			serviceId: svc.id,
			set: { MODE: 'staged-only' },
			unset: []
		});

		const ids = handlePush(ctx.db, testSecrets, testSettings, push());
		expect(ids).toHaveLength(1);
		const created = deployments().find((d) => d.id === ids[0])!;
		expect(created).toMatchObject({ status: 'queued', commit: SHA_B, createdBy: null });
		expect(JSON.parse(testSecrets.decrypt(created.variables)).MODE).toBe('live');
		expect(changes.summary(ctx, env.id).count).toBe(1); // the staged edit is still staged
	});

	it('ignores other repositories, branches, tags, deletions, missing installations and repeats', () => {
		const { ctx } = deployedRepo({ installationId: '99' });
		const none = (p: object) =>
			expect(handlePush(ctx.db, testSecrets, testSettings, push(p))).toEqual([]);
		none({ repository: { full_name: 'acme/other' } });
		none({ ref: 'refs/heads/develop' });
		none({ ref: 'refs/tags/v1' });
		none({ deleted: true });
		none({ after: SHA_A }); // already deployed
		none({ installation: undefined }); // unattributed webhook
		none({ installation: { id: 12345 } }); // unconnected installation
		expect(handlePush(ctx.db, testSecrets, testSettings, push())).toHaveLength(1);
		none({}); // the same push delivered twice
	});

	it('never triggers another organization from a webhook installation', () => {
		const { ctx, deployments } = deployedRepo({ installationId: '99' });
		// a second organization points at the same repository URL
		const other = seedCtx(ctx.db);
		const otherProject = projects.create(other, { name: 'Rival' });
		const [otherEnv] = environments.list(other, otherProject.id);
		const otherSvc = services.create(other, {
			projectId: otherProject.id,
			kind: 'repo',
			source: {
				type: 'repo',
				repo: 'https://github.com/Acme/API.git',
				branch: 'main',
				rootDirectory: '/',
				installationId: null,
				autoDeploy: true
			}
		});
		const [otherFirst] = changes.deploy(other, otherEnv!.id);
		ctx.db.update(deployment).set({ commit: SHA_A }).where(eq(deployment.id, otherFirst!.id)).run();

		const ids = handlePush(ctx.db, testSecrets, testSettings, push());
		expect(ids).toHaveLength(1);
		expect(deployments()).toHaveLength(2);
		expect(
			ctx.db.select().from(deployment).where(eq(deployment.serviceId, otherSvc.id)).all()
		).toHaveLength(1);
	});

	it('skips pushes outside the root directory, unless the commit list is truncated', () => {
		const { ctx } = deployedRepo({ rootDirectory: '/services/api', installationId: '99' });
		expect(
			handlePush(
				ctx.db,
				testSecrets,
				testSettings,
				push({ commits: [{ modified: ['docs/readme.md'] }] })
			)
		).toEqual([]);
		const many = Array.from({ length: 20 }, () => ({ modified: ['docs/readme.md'] }));
		expect(handlePush(ctx.db, testSecrets, testSettings, push({ commits: many }))).toHaveLength(1);
		const { ctx: other } = deployedRepo({ rootDirectory: 'services/api', installationId: '99' });
		expect(
			handlePush(
				other.db,
				testSecrets,
				testSettings,
				push({ commits: [{ added: ['services/api/app.js'] }] })
			)
		).toHaveLength(1);
	});

	it('deploys only pushes that touch the watch paths', () => {
		const { ctx } = deployedRepo({ watchPaths: ['src/**', '!**/*.md'], installationId: '99' });
		const pushOf = (...files: string[]) =>
			handlePush(ctx.db, testSecrets, testSettings, push({ commits: [{ modified: files }] }));
		expect(pushOf('docs/guide.md', 'README.md')).toEqual([]);
		expect(pushOf('src/notes.md')).toEqual([]);
		expect(pushOf('src/app.ts')).toHaveLength(1);
	});

	it('respects deploy on push being turned off', () => {
		const { ctx } = deployedRepo({ autoDeploy: false, installationId: '99' });
		expect(handlePush(ctx.db, testSecrets, testSettings, push())).toEqual([]);
	});
});

describe('polling', () => {
	const head = (sha: string) =>
		vi.fn((init?: RequestInit) =>
			(init?.headers as Record<string, string>)['if-none-match'] === `"${sha}"`
				? new Response(null, { status: 304 })
				: new Response(sha, { headers: { etag: `"${sha}"` } })
		);

	it('deploys new commits, once, and uses ETags for unchanged branches', async () => {
		const { ctx, deployments } = deployedRepo({ installationId: '99' });
		let current = SHA_A;
		const route = vi.fn((init?: RequestInit) => head(current)(init));
		const fetcher = github({
			'POST /app/installations/99/access_tokens': tokenRoute,
			'GET /repos/acme/api/commits/main': route
		});
		const poll = () => pollRepositories(ctx.db, testSecrets, testSettings, fetcher);

		expect(await poll()).toEqual([]);
		current = SHA_B;
		const ids = await poll();
		expect(ids).toHaveLength(1);
		expect(deployments().find((d) => d.id === ids[0])?.commit).toBe(SHA_B);
		// token minted for polling must be scoped strictly to the polled repository
		const tokenCall = fetcher.mock.calls.find(([url]) => String(url).includes('/access_tokens'));
		expect(JSON.parse(String(tokenCall![1]!.body))).toEqual({ repositories: ['api'] });
		expect(await poll()).toEqual([]);
		expect(route.mock.results.at(-1)?.value.status).toBe(304);
	});

	it('isolates polling across organizations so one tenant cannot piggyback on another’s token', async () => {
		const { ctx, deployments } = deployedRepo({ installationId: '99' });
		const other = seedCtx(ctx.db);
		const otherProject = projects.create(other, { name: 'Rival' });
		const [otherEnv] = environments.list(other, otherProject.id);
		const otherSvc = services.create(other, {
			projectId: otherProject.id,
			kind: 'repo',
			source: {
				type: 'repo',
				repo: 'https://github.com/Acme/API.git',
				branch: 'main',
				rootDirectory: '/',
				installationId: null,
				autoDeploy: true
			}
		});
		const [otherFirst] = changes.deploy(other, otherEnv!.id);
		ctx.db.update(deployment).set({ commit: SHA_A }).where(eq(deployment.id, otherFirst!.id)).run();

		const fetcher = github({
			'POST /app/installations/99/access_tokens': tokenRoute,
			'GET /repos/acme/api/commits/main': (init) => {
				const auth = (init?.headers as Record<string, string>).authorization;
				// private repo: only authenticated requests succeed
				if (auth === 'Bearer ghs_install') return new Response(SHA_B);
				return Response.json({ message: 'Not Found' }, { status: 404 });
			}
		});
		const log = vi.fn();
		const ids = await pollRepositories(ctx.db, testSecrets, testSettings, fetcher, log);
		expect(ids).toHaveLength(1);
		expect(deployments()).toHaveLength(2);
		expect(
			ctx.db.select().from(deployment).where(eq(deployment.serviceId, otherSvc.id)).all()
		).toHaveLength(1);
		expect(log).toHaveBeenCalledWith(expect.stringContaining('Not Found'));
	});

	it('polls public repositories anonymously at most every five minutes', async () => {
		const { ctx } = deployedRepo();
		const route = vi.fn((init?: RequestInit) => head(SHA_A)(init));
		const fetcher = github({ 'GET /repos/acme/api/commits/main': route });
		const at = (ms: number) =>
			pollRepositories(ctx.db, testSecrets, testSettings, fetcher, undefined, ms);
		await at(0);
		await at(60_000);
		expect(route).toHaveBeenCalledOnce();
		await at(ANONYMOUS_POLL_MS);
		expect(route).toHaveBeenCalledTimes(2);
		expect(
			(route.mock.calls[0]![0]?.headers as Record<string, string>).authorization
		).toBeUndefined();
	});

	it('waits for a new commit when nothing has been built yet', async () => {
		const { ctx } = deployedRepo({ commit: null });
		const fetcher = github({ 'GET /repos/acme/api/commits/main': head(SHA_B) });
		expect(await pollRepositories(ctx.db, testSecrets, testSettings, fetcher)).toEqual([]);
		expect(await pollRepositories(ctx.db, testSecrets, testSettings, fetcher)).toEqual([]);
	});

	it('checks the root directory against the changed files, with the installation token', async () => {
		const { ctx } = deployedRepo({ rootDirectory: 'services/api', installationId: '99' });
		const compare = vi.fn(() => Response.json({ files: [{ filename: 'docs/readme.md' }] }));
		const fetcher = github({
			'POST /app/installations/99/access_tokens': tokenRoute,
			'GET /repos/acme/api/commits/main': (init) => {
				expect((init?.headers as Record<string, string>).authorization).toBe('Bearer ghs_install');
				return new Response(SHA_B);
			},
			[`GET /repos/acme/api/compare/${SHA_A}...${SHA_B}`]: compare
		});
		expect(await pollRepositories(ctx.db, testSecrets, testSettings, fetcher)).toEqual([]);
		expect(compare).toHaveBeenCalledOnce();
	});

	it('looks at a commit again when GitHub could not say what changed', async () => {
		const { ctx } = deployedRepo({ rootDirectory: 'services/api', installationId: '99' });
		let down = true;
		const fetcher = github({
			'POST /app/installations/99/access_tokens': tokenRoute,
			'GET /repos/acme/api/commits/main': head(SHA_B),
			[`GET /repos/acme/api/compare/${SHA_A}...${SHA_B}`]: () =>
				down
					? Response.json({ message: 'Server Error' }, { status: 502 })
					: Response.json({ files: [{ filename: 'services/api/app.js' }] })
		});
		const poll = () => pollRepositories(ctx.db, testSecrets, testSettings, fetcher, vi.fn());
		expect(await poll()).toEqual([]);
		down = false;
		expect(await poll()).toHaveLength(1);
		expect(await poll()).toEqual([]);
	});

	it('deploys after a force-push that removed the commit it ran', async () => {
		const { ctx } = deployedRepo({ rootDirectory: 'services/api', installationId: '99' });
		const fetcher = github({
			'POST /app/installations/99/access_tokens': tokenRoute,
			'GET /repos/acme/api/commits/main': head(SHA_B)
		});
		expect(await pollRepositories(ctx.db, testSecrets, testSettings, fetcher)).toHaveLength(1);
	});

	it('says plainly when the app’s key is unreadable, and only once an hour', async () => {
		const { ctx } = deployedRepo({ installationId: '99' });
		ctx.db
			.update(githubApp)
			.set({ privateKey: testSecrets.encrypt('not-a-real-key') })
			.run();
		const log = vi.fn();
		const fetcher = github({});
		const at = (ms: number) =>
			pollRepositories(ctx.db, testSecrets, testSettings, fetcher, log, ms);
		await at(0);
		expect(log).toHaveBeenCalledOnce();
		expect(log.mock.calls[0]![0]).toContain(
			"The GitHub App's private key can't be read. Reconnect the GitHub App in Settings."
		);
		expect(log.mock.calls[0]![0]).not.toContain('DECODER');
		// the same failure on every poll isn't repeated
		await at(60_000);
		await at(REPEAT_LOG_MS - 1);
		expect(log).toHaveBeenCalledOnce();
		await at(REPEAT_LOG_MS);
		expect(log).toHaveBeenCalledTimes(2);
	});

	it('logs GitHub errors and carries on', async () => {
		const { ctx } = deployedRepo();
		const log = vi.fn();
		const fetcher = github({
			'GET /repos/acme/api/commits/main': () =>
				Response.json({ message: 'API rate limit exceeded' }, { status: 403 })
		});
		expect(await pollRepositories(ctx.db, testSecrets, testSettings, fetcher, log)).toEqual([]);
		expect(log).toHaveBeenCalledWith(expect.stringContaining('API rate limit exceeded'));
	});
});

describe('build tokens', () => {
	it('gives builds of private repositories a fresh token, and public ones none', async () => {
		const { ctx } = deployedRepo({ installationId: '99' });
		const row = ctx.db.select().from(deployment).get()!;
		const desired = {
			revision: 'r',
			networks: [],
			containers: [],
			ingress: { httpPort: 80, tls: false, routes: [] },
			builds: [
				{
					deploymentId: row.id,
					serviceId: row.serviceId,
					organizationId: ctx.organizationId,
					repo: 'x',
					ref: 'main',
					commit: null,
					token: null,
					rootDirectory: '/',
					builder: 'railpack' as const,
					dockerfilePath: null,
					buildCommand: null,
					startCommand: null,
					image: 'i',
					secrets: {},
					scan: 'warn' as const
				}
			],
			scans: [],
			deletedVolumes: [],
			backups: [],
			restores: [],
			drills: [],
			queries: [],
			bucketRequests: [],
			mesh: null,
			tcpProxies: [],
			tunnel: null,
			agentUpdate: null
		};
		const fetcher = github({ 'POST /app/installations/99/access_tokens': tokenRoute });
		const withTokens = await attachBuildTokens(ctx.db, testSecrets, desired, fetcher);
		expect(withTokens.builds[0]!.token).toBe('ghs_install');
		expect(withTokens.revision).toBe('r');
		expect(
			await attachBuildTokens(ctx.db, testSecrets, { ...desired, builds: [] }, fetcher)
		).toEqual({ ...desired, builds: [] });
	});
});

describe('installation tokens never cross organizations or leave GitHub', () => {
	function connected() {
		const ctx = seedApp();
		ctx.db
			.insert(githubInstallation)
			.values({
				id: '99',
				organizationId: ctx.organizationId,
				account: 'Acme',
				accountType: 'Organization',
				htmlUrl: 'x'
			})
			.run();
		return ctx;
	}
	const source = (repo: string, installationId: string | null = '99') => ({
		type: 'repo' as const,
		repo,
		branch: 'main',
		rootDirectory: '/',
		installationId
	});

	it('refuses an installation another organization connected', async () => {
		const owner = connected();
		const other = seedCtx(owner.db);
		const project = projects.create(other, { name: 'Elsewhere' });
		expect(() =>
			services.create(other, {
				projectId: project.id,
				kind: 'repo',
				source: source('https://github.com/acme/api')
			})
		).toThrow('not connected to this organization');
		const fetcher = github({ 'POST /app/installations/99/access_tokens': tokenRoute });
		await expect(
			tokenForSource(
				owner.db,
				testSecrets,
				source('https://github.com/acme/api'),
				other.organizationId,
				fetcher
			)
		).rejects.toThrow('not connected to this organization');
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('only issues tokens for GitHub over HTTPS, restricted to the one repository', async () => {
		const ctx = connected();
		const fetcher = github({ 'POST /app/installations/99/access_tokens': tokenRoute });
		for (const repo of [
			'https://attacker.example/acme/api',
			'http://github.com/acme/api',
			'https://github.com:8443/acme/api',
			'https://user:pass@github.com/acme/api'
		]) {
			expect(
				await tokenForSource(ctx.db, testSecrets, source(repo), ctx.organizationId, fetcher)
			).toBeNull();
		}
		expect(fetcher).not.toHaveBeenCalled();

		expect(
			await tokenForSource(
				ctx.db,
				testSecrets,
				source('https://github.com/Acme/API.git'),
				ctx.organizationId,
				fetcher
			)
		).toBe('ghs_install');
		expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toEqual({
			repositories: ['api']
		});
	});

	it('leaves a build without a token rather than failing the node when the source is not allowed', async () => {
		const owner = connected();
		const other = seedCtx(owner.db);
		const project = projects.create(other, { name: 'Elsewhere' });
		const [env] = environments.list(other, project.id);
		const svc = services.create(other, {
			projectId: project.id,
			kind: 'repo',
			source: source('https://github.com/acme/api', null)
		});
		// the installation ID arrives some other way, e.g. an old snapshot
		const [dep] = changes.deploy(other, env!.id);
		const row = owner.db.select().from(deployment).where(eq(deployment.id, dep!.id)).get()!;
		owner.db
			.update(deployment)
			.set({ config: { ...row.config, source: source('https://github.com/acme/api') } })
			.where(eq(deployment.id, dep!.id))
			.run();
		const fetcher = github({ 'POST /app/installations/99/access_tokens': tokenRoute });
		const desired = await attachBuildTokens(
			owner.db,
			testSecrets,
			{
				revision: 'r',
				networks: [],
				containers: [],
				builds: [
					{
						deploymentId: dep!.id,
						serviceId: svc.id,
						organizationId: other.organizationId,
						repo: 'https://github.com/acme/api',
						ref: 'main',
						commit: null,
						token: null,
						rootDirectory: '/',
						builder: 'railpack',
						dockerfilePath: null,
						buildCommand: null,
						startCommand: null,
						image: 'tramline/x:y',
						secrets: {},
						scan: 'off'
					}
				],
				scans: [],
				deletedVolumes: [],
				backups: [],
				restores: [],
				drills: [],
				queries: [],
				bucketRequests: [],
				mesh: null,
				tcpProxies: [],
				tunnel: null,
				agentUpdate: null,
				ingress: { httpPort: 80, tls: false, routes: [] }
			},
			fetcher
		);
		expect(desired.builds[0]!.token).toBeNull();
		expect(fetcher).not.toHaveBeenCalled();
	});
});
