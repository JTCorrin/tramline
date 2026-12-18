import {
	DEFAULT_SERVICE_CONFIG,
	mergeConfig,
	UpdatePreviewSettings,
	type PreviewSettings,
	type ServiceConfig
} from '@tramline/contracts';
import { and, eq, isNotNull } from 'drizzle-orm';
import { AppError, notFound } from '../api/errors';
import type { Secrets } from '../crypto';
import type { Db } from '../db/client';
import {
	environment,
	githubInstallation,
	member,
	previewSettings,
	project,
	serviceInstance,
	user
} from '../db/schema';
import { githubFullName } from '../github/api';
import type { PlatformSettings } from '../settings';
import { requireEnvironment, requireProject } from './access';
import * as changes from './changes';
import type { Ctx } from './context';
import * as environments from './environments';

/**
 * Pull request previews. With previews on, a pull request against a branch
 * the project's base environment deploys gets `pr-<number>`: a copy of that
 * environment whose services build the pull request's branch. Pushes to the
 * branch deploy it like any tracked branch, and closing the pull request
 * deletes it. Pull requests from forks never get one, because a preview runs
 * the pull request's code with a copy of the base environment's variables.
 */

type RepoSource = Extract<ServiceConfig['source'], { type: 'repo' }>;

function repoSources(db: Db, environmentId: string) {
	return db
		.select({ config: serviceInstance.config })
		.from(serviceInstance)
		.where(and(eq(serviceInstance.environmentId, environmentId), isNotNull(serviceInstance.config)))
		.all()
		.map((row) => mergeConfig(DEFAULT_SERVICE_CONFIG, row.config!).source)
		.filter((source): source is RepoSource => source?.type === 'repo');
}

export function get(ctx: Ctx, projectId: string): PreviewSettings {
	requireProject(ctx, projectId);
	const row = ctx.db
		.select({ settings: previewSettings, name: user.name })
		.from(previewSettings)
		.innerJoin(user, eq(user.id, previewSettings.enabledBy))
		.where(eq(previewSettings.projectId, projectId))
		.get();
	if (!row) return null;
	return {
		baseEnvironmentId: row.settings.baseEnvironmentId,
		maxPreviews: row.settings.maxPreviews,
		enabledBy: { id: row.settings.enabledBy, name: row.name },
		createdAt: row.settings.createdAt.toISOString()
	};
}

/** Turns previews on, or changes them. Webhooks then deploy previews as the caller. */
export function set(ctx: Ctx, projectId: string, input: UpdatePreviewSettings) {
	requireProject(ctx, projectId);
	const { baseEnvironmentId, maxPreviews } = UpdatePreviewSettings.parse(input);
	const base = requireEnvironment(ctx, baseEnvironmentId);
	if (base.projectId !== projectId) throw notFound('Environment');
	if (base.pullRequest) {
		throw new AppError('conflict', 'A preview can’t be the base for other previews');
	}
	if (!repoSources(ctx.db, base.id).length) {
		throw new AppError(
			'conflict',
			`Nothing in ${base.name} deploys from a GitHub branch yet, so there's nothing to preview`
		);
	}
	ctx.db
		.insert(previewSettings)
		.values({ projectId, baseEnvironmentId, maxPreviews, enabledBy: ctx.userId })
		.onConflictDoUpdate({
			target: previewSettings.projectId,
			set: { baseEnvironmentId, maxPreviews, enabledBy: ctx.userId }
		})
		.run();
	return get(ctx, projectId)!;
}

/** Turns previews off. Previews already running stay until their pull requests close. */
export function disable(ctx: Ctx, projectId: string) {
	requireProject(ctx, projectId);
	ctx.db.delete(previewSettings).where(eq(previewSettings.projectId, projectId)).run();
}

export interface PullRequestPayload {
	action: string;
	number: number;
	pull_request: {
		html_url: string;
		head: { ref: string; repo: { full_name: string } | null };
		base: { ref: string; repo: { full_name: string } };
	};
	installation?: { id: number | string };
}

/** What a pull_request webhook did, project by project. */
export interface PreviewOutcome {
	projectId: string;
	environmentId?: string;
	result: 'created' | 'removed' | 'skipped';
	reason?: string;
}

const PREVIEW_OPENS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

/**
 * Handles a pull_request webhook: opening a pull request (or pushing to one
 * without a preview yet) creates and deploys its preview; closing it deletes it.
 */
export function handlePullRequest(
	db: Db,
	secrets: Secrets,
	settings: PlatformSettings,
	payload: PullRequestPayload
): PreviewOutcome[] {
	const installationId = payload.installation?.id != null ? String(payload.installation.id) : null;
	if (!installationId) return [];
	const installation = db
		.select({ id: githubInstallation.id, organizationId: githubInstallation.organizationId })
		.from(githubInstallation)
		.where(eq(githubInstallation.id, installationId))
		.get();
	if (!installation) return [];
	const pr = payload.pull_request;
	const repo = pr.base.repo.full_name.toLowerCase();

	if (payload.action === 'closed') {
		return closePreviews(db, secrets, settings, installation.organizationId, repo, payload.number);
	}
	if (!PREVIEW_OPENS.has(payload.action)) return [];

	const projects = db
		.select({ settings: previewSettings })
		.from(previewSettings)
		.innerJoin(project, eq(project.id, previewSettings.projectId))
		.where(eq(project.organizationId, installation.organizationId))
		.all();
	const outcomes: PreviewOutcome[] = [];
	for (const { settings: preview } of projects) {
		const skip = (reason: string) =>
			outcomes.push({ projectId: preview.projectId, result: 'skipped', reason });
		// the base environment must deploy the branch the pull request goes into
		const tracks = (source: RepoSource) =>
			githubFullName(source.repo) === repo &&
			source.branch === pr.base.ref &&
			(!source.installationId || source.installationId === installation.id);
		if (!repoSources(db, preview.baseEnvironmentId).some(tracks)) continue;

		const existing = db
			.select()
			.from(environment)
			.where(eq(environment.projectId, preview.projectId))
			.all();
		const name = `pr-${payload.number}`;
		const mine = existing.find(
			(env) => env.pullRequest?.repo === repo && env.pullRequest.number === payload.number
		);
		if (mine) continue; // pushes to its branch deploy it
		if (pr.head.repo?.full_name.toLowerCase() !== repo) {
			skip('Pull requests from forks don’t get previews');
			continue;
		}
		if (existing.some((env) => env.name === name)) {
			skip(`There's already an environment named ${name}`);
			continue;
		}
		if (existing.filter((env) => env.pullRequest).length >= preview.maxPreviews) {
			skip(`The project already runs ${preview.maxPreviews} previews, its most`);
			continue;
		}
		const ctx: Ctx = {
			db,
			secrets,
			settings,
			userId: preview.enabledBy,
			organizationId: installation.organizationId
		};
		// previews act as whoever turned them on, so only while they're still a member
		const stillMember = db
			.select({ id: member.id })
			.from(member)
			.where(
				and(eq(member.organizationId, ctx.organizationId), eq(member.userId, preview.enabledBy))
			)
			.get();
		if (!stillMember) {
			skip('Whoever turned previews on has left the organization; turn them on again');
			continue;
		}
		const env = environments.create(
			ctx,
			{ projectId: preview.projectId, name, copyFrom: preview.baseEnvironmentId },
			{
				pullRequest: { repo, number: payload.number, branch: pr.head.ref, url: pr.html_url },
				adjust: (config) =>
					config.source?.type === 'repo' && tracks(config.source)
						? // pushes to the branch keep the preview up to date
							{ ...config, source: { ...config.source, branch: pr.head.ref, autoDeploy: true } }
						: config
			}
		);
		try {
			changes.deploy(ctx, env.id);
		} catch (error) {
			// a preview that can't deploy is no use; drop it rather than leave it staged
			environments.remove(ctx, env.id);
			skip(error instanceof Error ? error.message : String(error));
			continue;
		}
		outcomes.push({ projectId: preview.projectId, environmentId: env.id, result: 'created' });
	}
	return outcomes;
}

function closePreviews(
	db: Db,
	secrets: Secrets,
	settings: PlatformSettings,
	organizationId: string,
	repo: string,
	number: number
): PreviewOutcome[] {
	const previews = db
		.select({ environment })
		.from(environment)
		.innerJoin(project, eq(project.id, environment.projectId))
		.where(and(eq(project.organizationId, organizationId), isNotNull(environment.pullRequest)))
		.all()
		.map((row) => row.environment)
		.filter((env) => env.pullRequest!.repo === repo && env.pullRequest!.number === number);
	// removing an environment needs no one in particular
	const ctx: Ctx = { db, secrets, settings, userId: '', organizationId };
	return previews.map((env) => {
		try {
			environments.remove(ctx, env.id);
			return { projectId: env.projectId, environmentId: env.id, result: 'removed' as const };
		} catch (error) {
			return {
				projectId: env.projectId,
				environmentId: env.id,
				result: 'skipped' as const,
				reason: error instanceof Error ? error.message : String(error)
			};
		}
	});
}
