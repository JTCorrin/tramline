import type {
	ControlPlaneUpdate,
	DesiredControlPlaneUpdate,
	InstallUpdate,
	JobReport,
	UpdateStatus
} from '@tramline/contracts';
import { InstallUpdate as InstallSchema } from '@tramline/contracts';
import { desc, eq, isNotNull } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { ulid } from 'ulid';
import { AppError } from '../api/errors';
import type { DbOrTx } from '../db/client';
import { controlPlaneUpdate, node } from '../db/schema';
import { machineBeingCreated } from '../domain/adapters';
import { requireInstallAdmin } from '../domain/admins';
import type { Ctx } from '../domain/context';
import { notifyNodes } from '../nodes/bus';
import { currentMachineAction } from '../nodes/machine-action';
import { nodeStatus } from '../nodes/registry';
import type { PlatformSettings } from '../settings';
import { compareVersions, isRelease, latestRelease, type LatestRelease } from './releases';

/**
 * Updating Tramline from its GitHub releases. Twice a day it asks GitHub for
 * the latest release; an install admin updates to it from the control plane
 * on Nodes. The agent Docker Compose runs next to the control plane does the
 * update (the control plane has no Docker socket), with a copy of the
 * database to go back to.
 */

/** How often to ask GitHub for the latest release. */
export const RELEASE_CHECK_INTERVAL_MS = 12 * 3600_000;
/** How long an update may take before it counts as failed. */
export const UPDATE_TIMEOUT_MS = 30 * 60_000;

let known: {
	release: LatestRelease | null;
	checkedAt: string | null;
	error: string | null;
} = { release: null, checkedAt: null, error: null };

/** The version running: a release such as `0.2.0`, or a build of main's commit. */
export const currentVersion = (settings: PlatformSettings) => settings.version || 'dev';

/** Asks GitHub for the latest release, unless checks are off. Never throws. */
export async function checkForUpdates(
	settings: PlatformSettings,
	{ fetch: fetchImpl = fetch, now = new Date() }: { fetch?: typeof fetch; now?: Date } = {}
) {
	if (!settings.releases) return known;
	try {
		const release = await latestRelease(settings.releases, {
			version: currentVersion(settings),
			fetch: fetchImpl
		});
		known = { release, checkedAt: now.toISOString(), error: null };
	} catch (error) {
		known = {
			release: known.release,
			checkedAt: now.toISOString(),
			error: error instanceof Error ? error.message : String(error)
		};
	}
	return known;
}

/** For tests: forget what the last check found. */
export function forgetReleases() {
	known = { release: null, checkedAt: null, error: null };
}

let ownContainer: string | null | undefined;

/**
 * The container this control plane runs in: Docker mounts its `hostname`,
 * `hosts` and `resolv.conf` from a directory named after its ID. Null outside
 * a container.
 */
export function controlPlaneContainer(mountinfo = '/proc/self/mountinfo'): string | null {
	if (ownContainer !== undefined) return ownContainer;
	try {
		ownContainer =
			readFileSync(mountinfo, 'utf8').match(/\/containers\/([0-9a-f]{64})\//)?.[1] ?? null;
	} catch {
		ownContainer = null;
	}
	return ownContainer;
}

/** For tests: the container to say Tramline runs in. */
export function setControlPlaneContainer(id: string | null | undefined) {
	ownContainer = id;
}

type Row = typeof controlPlaneUpdate.$inferSelect;

/** An update as it stands; one never finished counts as failed after the timeout. */
function settle(row: Row, now = Date.now()): Row {
	if (row.finishedAt || now - Date.parse(row.requestedAt) < UPDATE_TIMEOUT_MS) return row;
	return {
		...row,
		state: 'failed',
		error: row.error ?? "The update didn't finish within 30 minutes",
		finishedAt: new Date(Date.parse(row.requestedAt) + UPDATE_TIMEOUT_MS).toISOString()
	};
}

function latestUpdate(db: DbOrTx) {
	const row = db
		.select()
		.from(controlPlaneUpdate)
		.orderBy(desc(controlPlaneUpdate.requestedAt), desc(controlPlaneUpdate.id))
		.limit(1)
		.get();
	return row ? settle(row) : null;
}

const toUpdate = (row: Row): ControlPlaneUpdate => ({
	id: row.id,
	version: row.version,
	fromVersion: row.fromVersion,
	state: row.state,
	detail: row.detail,
	error: row.error,
	requestedAt: row.requestedAt,
	finishedAt: row.finishedAt
});

/** The agent next to the control plane: the built-in `local` node. */
const localNode = (db: DbOrTx) => db.select().from(node).where(eq(node.name, 'local')).get();

/** Why an update can't start now, or null when it can. */
function blocked(db: DbOrTx, settings: PlatformSettings, update: Row | null): string | null {
	const current = currentVersion(settings);
	if (!isRelease(current)) {
		const build =
			current === 'dev' ? 'a development build' : `a build of main (${current.slice(0, 12)})`;
		return `This is ${build}, not a release, so it's updated where it was built. Once it runs a release, updates can be installed here.`;
	}
	if (update && !update.finishedAt) return 'An update is under way';
	// updating restarts Tramline, which would leave a machine half made, or switched off
	const creating = machineBeingCreated();
	if (creating) return `${creating}'s machine is being created. Update once that's done.`;
	const busy = db
		.select()
		.from(node)
		.where(isNotNull(node.machineAction))
		.all()
		.find((n) => currentMachineAction(n.machineAction, n.name)?.state === 'working');
	if (busy) {
		const doing = busy.machineAction!.kind === 'resize' ? 'changing size' : 'restarting';
		return `${busy.name} is ${doing}. Update once that's done.`;
	}
	if (!controlPlaneContainer()) {
		return "Tramline isn't running in a container here, so it can't update itself. Update it where you run it.";
	}
	const local = localNode(db);
	if (!local || nodeStatus(local) === 'offline') {
		return 'The agent next to Tramline (the local node) is offline, and it does the update. Start it with `docker compose up -d`.';
	}
	if (!local.info?.features?.includes('control-plane-update')) {
		return "The agent next to Tramline can't do updates: it's from before they were possible, or Docker Compose doesn't run it. Update once with `docker compose pull && docker compose up -d`.";
	}
	return null;
}

export function status(ctx: Ctx): UpdateStatus {
	requireInstallAdmin(ctx, 'see updates');
	const current = currentVersion(ctx.settings);
	const release = known.release;
	const available =
		!!release && isRelease(current) && compareVersions(release.info.version, current) > 0;
	const update = latestUpdate(ctx.db);
	return {
		current,
		release: isRelease(current),
		latest: release?.info ?? null,
		available,
		checkedAt: known.checkedAt,
		checkError: known.error,
		checking: !!ctx.settings.releases,
		blocked: blocked(ctx.db, ctx.settings, update),
		update: update ? toUpdate(update) : null
	};
}

/** Checks GitHub now, rather than waiting for the next check. */
export async function check(ctx: Ctx, options: { fetch?: typeof fetch } = {}) {
	requireInstallAdmin(ctx, 'check for updates');
	if (!ctx.settings.releases) {
		throw new AppError('conflict', 'Checking for updates is off (TRAMLINE_UPDATES=off)');
	}
	await checkForUpdates(ctx.settings, options);
	return status(ctx);
}

/**
 * Updates the control plane to the latest release. The agent next to it
 * pulls the release's images, swaps the control plane's container, and then
 * its own; Tramline is unreachable for a minute or two while it restarts.
 */
export function install(ctx: Ctx, input: InstallUpdate) {
	requireInstallAdmin(ctx, 'update Tramline');
	const { version } = InstallSchema.parse(input);
	const release = known.release;
	if (!release || release.info.version !== version) {
		throw new AppError(
			'conflict',
			release
				? `${version} isn't the latest release; ${release.info.version} is`
				: `Tramline doesn't know of release ${version}. Check for updates first.`
		);
	}
	const current = currentVersion(ctx.settings);
	if (isRelease(current) && compareVersions(version, current) <= 0) {
		throw new AppError('conflict', `Tramline is already on ${current}`);
	}
	const reason = blocked(ctx.db, ctx.settings, latestUpdate(ctx.db));
	if (reason) throw new AppError('conflict', reason);

	ctx.db
		.insert(controlPlaneUpdate)
		.values({
			id: `cpu_${ulid().toLowerCase()}`,
			version,
			fromVersion: current,
			webImage: release.images.web,
			agentImage: release.images.agent,
			container: controlPlaneContainer()!,
			nodeId: localNode(ctx.db)!.id,
			state: 'requested',
			requestedBy: ctx.userId,
			requestedAt: new Date().toISOString()
		})
		.run();
	notifyNodes();
	return status(ctx);
}

/** The update a node's agent should run: the latest one, asked of it and not finished. */
export function pendingUpdate(db: DbOrTx, nodeId: string): DesiredControlPlaneUpdate | null {
	const row = latestUpdate(db);
	if (!row || row.finishedAt || row.nodeId !== nodeId) return null;
	return {
		id: row.id,
		version: row.version,
		container: row.container,
		web: row.webImage,
		agent: row.agentImage
	};
}

/** Progress the agent reports on the update it was asked for; reports about any other are ignored. */
export function recordReport(
	db: DbOrTx,
	nodeId: string,
	report: Pick<JobReport, 'id' | 'state'> & { error?: string | null; detail?: string | null }
) {
	const row = db
		.select()
		.from(controlPlaneUpdate)
		.where(eq(controlPlaneUpdate.id, report.id))
		.get();
	if (!row || row.nodeId !== nodeId || settle(row).finishedAt) return;
	const done = report.state !== 'running';
	const next = {
		state: report.state,
		detail: report.detail ?? null,
		error: report.error ?? null,
		finishedAt: done ? new Date().toISOString() : null
	};
	if (row.state === next.state && row.detail === next.detail && row.error === next.error && !done) {
		return;
	}
	db.update(controlPlaneUpdate).set(next).where(eq(controlPlaneUpdate.id, row.id)).run();
	if (done) notifyNodes();
}
