import type { Secrets } from '../crypto';
import type { Db } from '../db/client';
import {
	deployCommit,
	wantsDeploy,
	trackedInstances,
	type TrackedInstance
} from '../domain/autodeploy';
import type { PlatformSettings } from '../settings';
import { branchHead, changedFiles, GitHubError, githubFullName } from './api';
import { installationToken, matchInstallation, ownsInstallation } from './app';

/** Last ETag and head seen per `repo#branch`, so unchanged branches cost a free 304. */
const heads = new Map<string, { etag: string | null; sha: string }>();
/** The head each instance last acted on (deployed or deliberately skipped). */
const seen = new Map<string, string>();
/** When each anonymously polled branch was last checked. */
const checked = new Map<string, number>();
/** The last error logged per branch, and when: the same one is logged again only hourly. */
const reported = new Map<string, { message: string; at: number }>();
/** How often the same polling error is logged again. */
export const REPEAT_LOG_MS = 60 * 60_000;

/**
 * Without the GitHub App, public repositories are polled anonymously, which
 * GitHub limits to 60 requests an hour for the whole install; check them
 * less often.
 */
export const ANONYMOUS_POLL_MS = 5 * 60_000;

/**
 * Checks GitHub for new commits on every tracked branch and deploys them.
 * The fallback when GitHub can't reach this install with webhooks.
 *
 * Only heads it sees change are deployed: an instance whose latest
 * deployment has no commit (e.g. the clone failed) waits for the next push
 * rather than being rebuilt on every poll.
 */
export async function pollRepositories(
	db: Db,
	secrets: Secrets,
	settings: PlatformSettings,
	fetcher?: typeof fetch,
	log: (message: string) => void = console.warn,
	now = Date.now()
) {
	const tracked = trackedInstances(db).filter((t) => githubFullName(t.config.source.repo));
	// group within an organization only so one tenant's installation token or ETag never leaks to another
	const groups = Map.groupBy(
		tracked,
		(t) => `${t.organizationId}:${githubFullName(t.config.source.repo)}#${t.config.source.branch}`
	);
	const deployed: string[] = [];

	for (const [key, targets] of groups) {
		const organizationId = targets[0]!.organizationId;
		const repo = githubFullName(targets[0]!.config.source.repo)!;
		const branch = targets[0]!.config.source.branch;
		try {
			// an explicit installation owned by this organization, or its installation on the repo owner
			const explicit = targets
				.map((t) => t.config.source.installationId)
				.find((id): id is string => !!id && ownsInstallation(db, organizationId, id));
			const installationId =
				explicit ?? matchInstallation(db, organizationId, targets[0]!.config.source.repo);
			if (!installationId) {
				if (now - (checked.get(key) ?? -Infinity) < ANONYMOUS_POLL_MS) continue;
				checked.set(key, now);
			}
			const token = installationId
				? await installationToken(
						db,
						secrets,
						installationId,
						fetcher,
						Date.now(),
						repo.split('/')[1]
					)
				: null;
			const previous = heads.get(key);
			const head = await branchHead(repo, branch, { token, etag: previous?.etag, fetcher });
			const sha = head.changed ? head.sha! : previous!.sha;
			heads.set(key, { etag: head.etag, sha });

			// one service that can't be looked at now doesn't hold back the others on its branch
			let failure: unknown;
			for (const target of targets) {
				try {
					const id = await consider(target, sha, repo, token);
					if (id) deployed.push(id);
				} catch (error) {
					failure ??= error;
				}
			}
			if (failure) throw failure;
			reported.delete(key);
		} catch (error) {
			const hint =
				error instanceof GitHubError && error.status === 404
					? ' (a private repository? connect the GitHub App in Settings)'
					: '';
			const message = `[github] polling ${repo}#${branch}: ${error instanceof Error ? error.message : error}${hint}`;
			// a broken key or a private repo fails the same way on every poll; say so hourly, not every minute
			const last = reported.get(key);
			if (!last || last.message !== message || now - last.at >= REPEAT_LOG_MS) {
				reported.set(key, { message, at: now });
				log(message);
			}
		}
	}

	// drop cache entries for instances that are no longer tracked
	const activeInstances = new Set(tracked.map((t) => `${t.serviceId}:${t.environmentId}`));
	for (const key of heads.keys()) if (!groups.has(key)) heads.delete(key);
	for (const key of checked.keys()) if (!groups.has(key)) checked.delete(key);
	for (const key of reported.keys()) if (!groups.has(key)) reported.delete(key);
	for (const key of seen.keys()) if (!activeInstances.has(key)) seen.delete(key);

	return deployed;

	async function consider(
		target: TrackedInstance,
		sha: string,
		repo: string,
		token: string | null
	) {
		const key = `${target.serviceId}:${target.environmentId}`;
		const baseline = seen.get(key) ?? target.latestCommit;
		const id = await decide(target, baseline, sha, repo, token);
		// only now: a commit that couldn't be looked at or deployed is tried on the next poll
		seen.set(key, sha);
		return id;
	}

	async function decide(
		target: TrackedInstance,
		baseline: string | null | undefined,
		sha: string,
		repo: string,
		token: string | null
	) {
		if (!baseline || baseline === sha) return null;
		const filtered =
			target.config.source.rootDirectory.replace(/\//g, '') ||
			(target.config.build.watchPaths ?? []).length;
		if (filtered) {
			const files = await changedFiles(repo, baseline, sha, { token, fetcher }).catch(
				(error: unknown) => {
					// the old commit is gone (a force-push), so what changed can't be known
					if (error instanceof GitHubError && [404, 422].includes(error.status)) return null;
					throw error;
				}
			);
			if (files && !wantsDeploy(files, target.config)) return null;
		}
		return deployCommit(
			db,
			secrets,
			settings,
			target,
			sha,
			`New commit ${sha.slice(0, 7)} on ${target.config.source.branch}`
		).id;
	}
}

/** Test seam: forget what was seen. */
export function resetPollState() {
	heads.clear();
	seen.clear();
	checked.clear();
	reported.clear();
}
