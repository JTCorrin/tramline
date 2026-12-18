import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { deployment, githubInstallation, member, serviceInstance } from '../db/schema';
import { seedCtx, testSecrets, testSettings } from '../testing';
import * as changes from './changes';
import * as environments from './environments';
import * as previews from './previews';
import * as projects from './projects';
import * as services from './services';
import * as variables from './variables';
import type { PullRequestPayload } from './previews';

/** A project whose production deploys acme/api's main branch, with a database beside it. */
function setup() {
	const ctx = seedCtx();
	ctx.db
		.insert(githubInstallation)
		.values({
			id: '99',
			organizationId: ctx.organizationId,
			account: 'Acme',
			accountType: 'Organization',
			htmlUrl: 'https://github.com/organizations/Acme/settings/installations/99'
		})
		.run();
	const project = projects.create(ctx, { name: 'Shop' });
	const [production] = environments.list(ctx, project.id);
	const api = services.create(ctx, {
		projectId: project.id,
		kind: 'repo',
		source: {
			type: 'repo',
			repo: 'https://github.com/Acme/API.git',
			branch: 'main',
			rootDirectory: '/',
			installationId: '99',
			autoDeploy: false
		}
	});
	services.stageConfig(ctx, api.id, production!.id, {
		networking: { port: 3000, publicDomain: true }
	});
	variables.stage(ctx, {
		environmentId: production!.id,
		serviceId: api.id,
		set: { API_KEY: 'not-a-real-key' },
		unset: []
	});
	const db = services.create(ctx, { projectId: project.id, kind: 'database', engine: 'postgres' });
	changes.deploy(ctx, production!.id);
	return { ctx, project, production: production!, api, db };
}

const pr = (overrides: Partial<PullRequestPayload> = {}, number = 12): PullRequestPayload => ({
	action: 'opened',
	number,
	pull_request: {
		html_url: `https://github.com/Acme/API/pull/${number}`,
		head: { ref: 'feature/login', repo: { full_name: 'Acme/API' } },
		base: { ref: 'main', repo: { full_name: 'Acme/API' } }
	},
	installation: { id: 99 },
	...overrides
});

const handle = (ctx: ReturnType<typeof seedCtx>, payload: PullRequestPayload) =>
	previews.handlePullRequest(ctx.db, testSecrets, testSettings, payload);

const instance = (ctx: ReturnType<typeof seedCtx>, serviceId: string, environmentId: string) =>
	ctx.db
		.select()
		.from(serviceInstance)
		.where(eq(serviceInstance.serviceId, serviceId))
		.all()
		.find((row) => row.environmentId === environmentId)!;

describe('pull request previews', () => {
	it('are off until someone turns them on, with a base that deploys a branch', () => {
		const { ctx, project, production } = setup();
		expect(previews.get(ctx, project.id)).toBeNull();
		expect(handle(ctx, pr())).toEqual([]);

		const settings = previews.set(ctx, project.id, { baseEnvironmentId: production.id });
		expect(settings).toMatchObject({
			baseEnvironmentId: production.id,
			maxPreviews: 5,
			enabledBy: { id: ctx.userId, name: expect.any(String) }
		});
		expect(previews.get(ctx, project.id)).toEqual(settings);
		expect(
			previews.set(ctx, project.id, { baseEnvironmentId: production.id, maxPreviews: 2 })
		).toMatchObject({ maxPreviews: 2 });

		// an environment with nothing from GitHub has nothing to preview
		const images = projects.create(ctx, { name: 'Images' });
		const [imagesEnv] = environments.list(ctx, images.id);
		expect(() => previews.set(ctx, images.id, { baseEnvironmentId: imagesEnv!.id })).toThrow(
			'deploys from a GitHub branch'
		);
		// nor can another project's environment be the base
		expect(() => previews.set(ctx, images.id, { baseEnvironmentId: production.id })).toThrow(
			'Environment not found'
		);
		// another organization can't see or change them
		const other = { ...seedCtx(ctx.db) };
		expect(() => previews.get(other, project.id)).toThrow('not found');
		expect(() => previews.disable(other, project.id)).toThrow('not found');

		previews.disable(ctx, project.id);
		expect(previews.get(ctx, project.id)).toBeNull();
	});

	it('copies the base for a pull request, builds its branch and deploys it', () => {
		const { ctx, project, production, api, db } = setup();
		previews.set(ctx, project.id, { baseEnvironmentId: production.id });

		const [outcome] = handle(ctx, pr());
		expect(outcome).toMatchObject({ projectId: project.id, result: 'created' });
		const preview = environments.get(ctx, outcome!.environmentId!);
		expect(preview).toMatchObject({
			name: 'pr-12',
			pullRequest: {
				repo: 'acme/api',
				number: 12,
				branch: 'feature/login',
				url: 'https://github.com/Acme/API/pull/12'
			}
		});

		// the app builds the PR's branch, and pushes to it redeploy the preview
		const app = instance(ctx, api.id, preview.id);
		expect(app.config!.source).toMatchObject({ branch: 'feature/login', autoDeploy: true });
		// it gets a domain of its own, and the base's variables
		expect(app.domain).toBeTruthy();
		expect(app.domain).not.toBe(instance(ctx, api.id, production.id).domain);
		expect(variables.list(ctx, { environmentId: preview.id, serviceId: api.id })).toEqual(
			expect.arrayContaining([expect.objectContaining({ key: 'API_KEY' })])
		);
		// production is untouched
		expect(instance(ctx, api.id, production.id).config!.source).toMatchObject({ branch: 'main' });

		// both services are deploying, and nothing is left staged
		const deployed = ctx.db
			.select()
			.from(deployment)
			.where(eq(deployment.environmentId, preview.id))
			.all();
		expect(deployed.map((d) => d.serviceId).sort()).toEqual([api.id, db.id].sort());
		expect(deployed.every((d) => d.createdBy === ctx.userId)).toBe(true);
		expect(changes.summary(ctx, preview.id).count).toBe(0);

		// a push to the branch, or the same PR again, doesn't make another
		expect(handle(ctx, pr({ action: 'synchronize' }))).toEqual([]);
		expect(handle(ctx, pr({ action: 'reopened' }))).toEqual([]);
		expect(environments.list(ctx, project.id)).toHaveLength(2);

		// closing it (merged or not) deletes the preview
		expect(handle(ctx, pr({ action: 'closed' }))).toEqual([
			{ projectId: project.id, environmentId: preview.id, result: 'removed' }
		]);
		expect(environments.list(ctx, project.id).map((e) => e.name)).toEqual(['production']);
		// and reopening it makes a new one
		expect(handle(ctx, pr({ action: 'reopened' }))).toMatchObject([{ result: 'created' }]);
	});

	it('closes previews even after previews were turned off', () => {
		const { ctx, project, production } = setup();
		previews.set(ctx, project.id, { baseEnvironmentId: production.id });
		handle(ctx, pr());
		previews.disable(ctx, project.id);
		expect(handle(ctx, pr({ action: 'closed' }))).toMatchObject([{ result: 'removed' }]);
		expect(environments.list(ctx, project.id)).toHaveLength(1);
	});

	it('ignores other repositories, branches, actions and installations', () => {
		const { ctx, project, production } = setup();
		previews.set(ctx, project.id, { baseEnvironmentId: production.id });
		const base = pr().pull_request;
		const none = (payload: PullRequestPayload) => expect(handle(ctx, payload)).toEqual([]);
		none(pr({ pull_request: { ...base, base: { ...base.base, ref: 'develop' } } }));
		none(
			pr({
				pull_request: {
					...base,
					base: { ref: 'main', repo: { full_name: 'acme/other' } },
					head: { ref: 'x', repo: { full_name: 'acme/other' } }
				}
			})
		);
		none(pr({ action: 'labeled' }));
		none(pr({ action: 'edited' }));
		none(pr({ installation: undefined }));
		none(pr({ installation: { id: 12345 } })); // not connected to Tramline
		none(pr({ action: 'closed' })); // no preview to close
		expect(environments.list(ctx, project.id)).toHaveLength(1);

		// an installation connected to another organization never reaches this one
		const other = seedCtx(ctx.db);
		ctx.db
			.update(githubInstallation)
			.set({ organizationId: other.organizationId })
			.where(eq(githubInstallation.id, '99'))
			.run();
		none(pr());
	});

	it('never previews a pull request from a fork', () => {
		const { ctx, project, production } = setup();
		previews.set(ctx, project.id, { baseEnvironmentId: production.id });
		const base = pr().pull_request;
		for (const repo of [{ full_name: 'mallory/api' }, null]) {
			expect(handle(ctx, pr({ pull_request: { ...base, head: { ref: 'main', repo } } }))).toEqual([
				{
					projectId: project.id,
					result: 'skipped',
					reason: 'Pull requests from forks don’t get previews'
				}
			]);
		}
		expect(environments.list(ctx, project.id)).toHaveLength(1);
	});

	it('stops at the most previews, and at a name already taken', () => {
		const { ctx, project, production } = setup();
		previews.set(ctx, project.id, { baseEnvironmentId: production.id, maxPreviews: 1 });
		expect(handle(ctx, pr({}, 1))).toMatchObject([{ result: 'created' }]);
		expect(handle(ctx, pr({}, 2))).toMatchObject([
			{ result: 'skipped', reason: 'The project already runs 1 previews, its most' }
		]);
		previews.set(ctx, project.id, { baseEnvironmentId: production.id, maxPreviews: 5 });
		environments.create(ctx, { projectId: project.id, name: 'pr-3' });
		expect(handle(ctx, pr({}, 3))).toMatchObject([
			{ result: 'skipped', reason: "There's already an environment named pr-3" }
		]);
		// closing a pull request leaves an environment it didn't make alone
		expect(handle(ctx, pr({ action: 'closed' }, 3))).toEqual([]);
		expect(environments.list(ctx, project.id).map((e) => e.name)).toContain('pr-3');
	});

	it('stops when whoever turned them on leaves the organization', () => {
		const { ctx, project, production } = setup();
		previews.set(ctx, project.id, { baseEnvironmentId: production.id });
		ctx.db.delete(member).where(eq(member.userId, ctx.userId)).run();
		expect(handle(ctx, pr())).toMatchObject([
			{ result: 'skipped', reason: expect.stringContaining('left the organization') }
		]);
		expect(environments.list({ ...ctx }, project.id)).toHaveLength(1);
	});

	it('drops a preview that fails to deploy', () => {
		const { ctx, project, production, api } = setup();
		previews.set(ctx, project.id, { baseEnvironmentId: production.id });
		// a staged change in the base that can't deploy: a public domain with no port
		services.stageConfig(ctx, api.id, production.id, { networking: { port: null } });
		expect(handle(ctx, pr())).toMatchObject([
			{ result: 'skipped', reason: expect.stringContaining('Set a port') }
		]);
		expect(environments.list(ctx, project.id)).toHaveLength(1);
	});

	it("can't use a preview as the base for previews", () => {
		const { ctx, project, production } = setup();
		previews.set(ctx, project.id, { baseEnvironmentId: production.id });
		const [created] = handle(ctx, pr());
		expect(() =>
			previews.set(ctx, project.id, { baseEnvironmentId: created!.environmentId! })
		).toThrow('can’t be the base');
	});
});
