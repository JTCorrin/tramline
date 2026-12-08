import { z } from 'zod';
import { RELEASE_VERSION } from './agent';

/**
 * Updating Tramline itself from a GitHub release: what's running, the latest
 * release, and how an update is going.
 */

export const ReleaseInfo = z.object({
	version: RELEASE_VERSION,
	/** The release's title, e.g. "Tramline 0.2.0". */
	name: z.string(),
	/** The release's page on GitHub. */
	url: z.string().url(),
	publishedAt: z.string().nullable(),
	/** Its notes, as Markdown. */
	notes: z.string()
});
export type ReleaseInfo = z.infer<typeof ReleaseInfo>;

export const ControlPlaneUpdate = z.object({
	id: z.string(),
	version: z.string(),
	/** What ran before. */
	fromVersion: z.string(),
	state: z.enum(['requested', 'running', 'succeeded', 'failed']),
	detail: z.string().nullable(),
	error: z.string().nullable(),
	requestedAt: z.string(),
	finishedAt: z.string().nullable()
});
export type ControlPlaneUpdate = z.infer<typeof ControlPlaneUpdate>;

export const UpdateStatus = z.object({
	/** The version running: a release (`0.2.0`), or a commit for a build of main. */
	current: z.string(),
	/** Whether `current` is a release. Updates are only offered from one. */
	release: z.boolean(),
	/** The latest release, as of the last check; null before one, or with checks off. */
	latest: ReleaseInfo.nullable(),
	/** Whether `latest` is newer than what's running. */
	available: z.boolean(),
	checkedAt: z.string().nullable(),
	checkError: z.string().nullable(),
	/** Whether checks are on (TRAMLINE_UPDATE_CHECK). */
	checking: z.boolean(),
	/** Why the update button can't be used, or null when it can. */
	blocked: z.string().nullable(),
	/** The latest update asked for. */
	update: ControlPlaneUpdate.nullable()
});
export type UpdateStatus = z.infer<typeof UpdateStatus>;

export const InstallUpdate = z.object({ version: RELEASE_VERSION }).strict();
export type InstallUpdate = z.infer<typeof InstallUpdate>;

/**
 * `tramline-release.json`, attached to each GitHub release: the images it
 * was built as, pinned by digest.
 */
export const ReleaseManifest = z.object({
	format: z.literal(1),
	version: RELEASE_VERSION,
	commit: z.string().regex(/^[0-9a-f]{40}$/),
	images: z.object({
		web: z.string(),
		agent: z.string()
	})
});
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;
