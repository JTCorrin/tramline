import { and, desc, eq, inArray, isNotNull, lt } from 'drizzle-orm';
import type { Secrets } from '../../crypto';
import type { DbOrTx } from '../../db/client';
import { backup, drill, project, restore, service, volume } from '../../db/schema';
import { notifyNodes } from '../../nodes/bus';
import { announceAll } from './jobs';
import { createBackup, createDrill, hasActiveJob, isMoving } from './records';
import { deleteObject, loadTarget, unreachableFrom } from './storage';

/** Give up on a backup or restore that hasn't finished after this long. */
export const JOB_TIMEOUT_MS = 6 * 3600_000;
const INTERVAL_MS = { daily: 24 * 3600_000, weekly: 7 * 24 * 3600_000 } as const;
/** Scheduled volumes get a restore drill of their newest backup this often. */
export const DRILL_INTERVAL_MS = 7 * 24 * 3600_000;

/**
 * Runs once a minute: starts scheduled backups that are due, fails jobs that
 * ran too long, drills each scheduled volume's newest backup weekly, and
 * deletes scheduled backups beyond each volume's retention.
 */
export async function runBackupSchedules(
	db: DbOrTx,
	secrets: Secrets,
	{
		now = Date.now(),
		fetcher = fetch,
		log = console.warn,
		allowLoopback = false
	}: {
		now?: number;
		fetcher?: typeof fetch;
		log?: (...args: unknown[]) => void;
		/** A local install, whose backup storage may be on loopback. */
		allowLoopback?: boolean;
	} = {}
) {
	let created = 0;
	let drilled = 0;
	const scheduled = db
		.select({ volume, service, organizationId: project.organizationId })
		.from(volume)
		.innerJoin(service, eq(volume.serviceId, service.id))
		.innerJoin(project, eq(service.projectId, project.id))
		.where(
			and(
				inArray(volume.backupSchedule, ['daily', 'weekly']),
				isNotNull(volume.environmentId),
				isNotNull(volume.nodeId)
			)
		)
		.all();

	for (const { volume: vol, service: svc, organizationId } of scheduled) {
		const target = loadTarget(db, secrets, organizationId);
		if (!target || hasActiveJob(db, vol.id) || isMoving(db, vol.id)) continue;
		// an older agent can't reach a self-hosted bucket: its backups wait for an update
		if (unreachableFrom(db, target, vol.nodeId!)) continue;
		const last = db
			.select({ createdAt: backup.createdAt })
			.from(backup)
			.where(and(eq(backup.volumeId, vol.id), eq(backup.trigger, 'scheduled')))
			.orderBy(desc(backup.createdAt))
			.get();
		const interval = INTERVAL_MS[vol.backupSchedule as keyof typeof INTERVAL_MS];
		if (last && now - last.createdAt.getTime() < interval) continue;
		createBackup(
			db,
			secrets,
			vol,
			svc,
			organizationId,
			'scheduled',
			null,
			target.prefix,
			new Date(now)
		);
		created++;
	}

	// jobs that never finished, e.g. the node went away
	const cutoff = new Date(now - JOB_TIMEOUT_MS);
	const timedOut = { status: 'failed' as const, error: 'Timed out', finishedAt: new Date(now) };
	db.update(backup)
		.set(timedOut)
		.where(and(inArray(backup.status, ['pending', 'running']), lt(backup.createdAt, cutoff)))
		.run();
	db.update(restore)
		.set(timedOut)
		.where(and(inArray(restore.status, ['pending', 'running']), lt(restore.createdAt, cutoff)))
		.run();
	db.update(drill)
		.set(timedOut)
		.where(and(inArray(drill.status, ['pending', 'running']), lt(drill.createdAt, cutoff)))
		.run();

	// a weekly restore drill of each scheduled volume's newest backup
	for (const { volume: vol } of scheduled) {
		const latest = db
			.select()
			.from(backup)
			.where(and(eq(backup.volumeId, vol.id), eq(backup.status, 'succeeded')))
			.orderBy(desc(backup.createdAt), desc(backup.id))
			.get();
		if (!latest) continue;
		const lastDrill = db
			.select({ createdAt: drill.createdAt })
			.from(drill)
			.innerJoin(backup, eq(drill.backupId, backup.id))
			.where(eq(backup.volumeId, vol.id))
			.orderBy(desc(drill.createdAt))
			.get();
		if (lastDrill && now - lastDrill.createdAt.getTime() < DRILL_INTERVAL_MS) continue;
		createDrill(db, latest.id, new Date(now));
		drilled++;
	}

	// retention: the newest N successful scheduled backups stay. Failures are trimmed on their
	// own, so a run of failed backups never pushes out the last good recovery points
	for (const { volume: vol } of scheduled) {
		const finished = (status: 'succeeded' | 'failed') =>
			db
				.select()
				.from(backup)
				.where(
					and(
						eq(backup.volumeId, vol.id),
						eq(backup.trigger, 'scheduled'),
						eq(backup.status, status)
					)
				)
				.orderBy(desc(backup.createdAt), desc(backup.id))
				.all()
				.slice(vol.backupRetention);
		const old = [...finished('succeeded'), ...finished('failed')];
		for (const row of old) {
			try {
				await deleteObject(db, secrets, row, fetcher, allowLoopback);
				db.delete(backup).where(eq(backup.id, row.id)).run();
			} catch (error) {
				log(`[backups] could not delete ${row.objectKey}: ${(error as Error).message}`);
			}
		}
	}

	if (created || drilled) {
		notifyNodes();
		announceAll(db);
	}
	/** Scheduled backups started. */
	return created;
}
