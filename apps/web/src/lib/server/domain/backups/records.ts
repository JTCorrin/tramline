import type { Backup, UpdateVolume, Volume } from '@tramline/contracts';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { AppError, notFound } from '../../api/errors';
import type { Secrets } from '../../crypto';
import type { DbOrTx } from '../../db/client';
import { backup, drill, project, restore, serviceMove, service, volume } from '../../db/schema';
import { publish } from '../../events';
import { newId } from '../../ids';
import { notifyNodes } from '../../nodes/bus';
import { requireInstance } from '../access';
import type { Ctx } from '../context';
import { isLocal } from '../domains';
import {
	deleteObject,
	loadTarget,
	sameNodeWarning,
	storageWaiting,
	unreachableFrom
} from './storage';

export type VolumeRow = typeof volume.$inferSelect;
export type BackupRow = typeof backup.$inferSelect;

const EXTENSION: Record<Backup['kind'], string> = {
	postgres: 'sql.gz.enc',
	mysql: 'sql.gz.enc',
	mongo: 'archive.gz.enc',
	volume: 'tar.gz.enc'
};

/** Native dumps for the database templates; everything else is archived. */
export function backupKind(svc: { kind: string; icon: string | null }): Backup['kind'] {
	return svc.kind === 'database' && ['postgres', 'mysql', 'mongo'].includes(svc.icon ?? '')
		? (svc.icon as Backup['kind'])
		: 'volume';
}

function volumeDto(ctx: Ctx, row: VolumeRow, svc: { kind: string; icon: string | null }): Volume {
	return {
		id: row.id,
		serviceId: row.serviceId!,
		environmentId: row.environmentId!,
		backupKind: backupKind(svc),
		backupSchedule: row.backupSchedule,
		backupRetention: row.backupRetention,
		backupWarning: sameNodeWarning(ctx.db, ctx.organizationId, row.nodeId),
		createdAt: row.createdAt.toISOString()
	};
}

export function listVolumes(ctx: Ctx, serviceId: string, environmentId: string): Volume[] {
	const { service: svc } = requireInstance(ctx, serviceId, environmentId);
	return ctx.db
		.select()
		.from(volume)
		.where(and(eq(volume.serviceId, serviceId), eq(volume.environmentId, environmentId)))
		.all()
		.map((row) => volumeDto(ctx, row, svc));
}

function requireVolume(ctx: Ctx, id: string) {
	const row = ctx.db
		.select({ volume, service, organizationId: project.organizationId, projectId: project.id })
		.from(volume)
		.innerJoin(service, eq(volume.serviceId, service.id))
		.innerJoin(project, eq(service.projectId, project.id))
		.where(and(eq(volume.id, id), eq(project.organizationId, ctx.organizationId)))
		.get();
	if (!row || !row.volume.environmentId) throw notFound('Volume');
	return row;
}

export function updateVolume(ctx: Ctx, id: string, patch: UpdateVolume): Volume {
	const { service: svc } = requireVolume(ctx, id);
	const row = ctx.db.update(volume).set(patch).where(eq(volume.id, id)).returning().get()!;
	return volumeDto(ctx, row, svc);
}

function backupDto(
	row: BackupRow,
	latest?: typeof restore.$inferSelect,
	latestDrill?: typeof drill.$inferSelect
): Backup {
	return {
		id: row.id,
		volumeId: row.volumeId,
		kind: row.kind,
		trigger: row.trigger,
		status: row.status,
		size: row.size,
		error: row.error,
		drill: latestDrill
			? {
					status: latestDrill.status,
					detail: latestDrill.detail,
					error: latestDrill.error,
					createdAt: latestDrill.createdAt.toISOString()
				}
			: null,
		restore: latest
			? {
					status: latest.status,
					error: latest.error,
					createdAt: latest.createdAt.toISOString()
				}
			: null,
		createdAt: row.createdAt.toISOString(),
		finishedAt: row.finishedAt?.toISOString() ?? null
	};
}

export function listBackups(ctx: Ctx, volumeId: string): Backup[] {
	requireVolume(ctx, volumeId);
	const rows = ctx.db
		.select()
		.from(backup)
		.where(eq(backup.volumeId, volumeId))
		.orderBy(desc(backup.createdAt), desc(backup.id))
		.all();
	const restores = rows.length
		? ctx.db
				.select()
				.from(restore)
				.where(
					inArray(
						restore.backupId,
						rows.map((r) => r.id)
					)
				)
				.orderBy(desc(restore.createdAt), desc(restore.id))
				.all()
		: [];
	const drills = rows.length
		? ctx.db
				.select()
				.from(drill)
				.where(
					inArray(
						drill.backupId,
						rows.map((r) => r.id)
					)
				)
				.orderBy(desc(drill.createdAt), desc(drill.id))
				.all()
		: [];
	return rows.map((row) =>
		backupDto(
			row,
			restores.find((r) => r.backupId === row.id),
			drills.find((d) => d.backupId === row.id)
		)
	);
}

/** Queues a restore drill of a finished backup. */
export function createDrill(db: DbOrTx, backupId: string, now = new Date()) {
	return db
		.insert(drill)
		.values({
			id: newId('drill'),
			backupId,
			status: 'pending',
			createdAt: now,
			updatedAt: now
		})
		.returning()
		.get();
}

/** Proves a backup can be restored, without touching the service. */
export function verifyBackup(ctx: Ctx, id: string): Backup {
	const { backup: row, projectId } = requireBackup(ctx, id);
	if (row.status !== 'succeeded')
		throw new AppError('conflict', 'Only finished backups can be verified');
	const running = ctx.db
		.select({ id: drill.id })
		.from(drill)
		.where(and(eq(drill.backupId, id), inArray(drill.status, ['pending', 'running'])))
		.get();
	if (running) throw new AppError('conflict', 'This backup is already being verified');
	const created = createDrill(ctx.db, id);
	notifyNodes();
	publish({ type: 'backups', projectId });
	return backupDto(row, undefined, created);
}

/** Creates a pending backup; the node holding the volume picks it up. */
export function createBackup(
	db: DbOrTx,
	secrets: Secrets,
	vol: VolumeRow,
	svc: { kind: string; icon: string | null },
	organizationId: string,
	trigger: Backup['trigger'],
	createdBy: string | null = null,
	prefix = '',
	now = new Date()
) {
	const id = newId('backup');
	const kind = backupKind(svc);
	const objectKey = [prefix, 'tramline', organizationId, vol.id, `${id}.${EXTENSION[kind]}`]
		.filter(Boolean)
		.join('/');
	return db
		.insert(backup)
		.values({
			id,
			volumeId: vol.id,
			organizationId,
			kind,
			trigger,
			status: 'pending',
			objectKey,
			wrappedKey: secrets.encrypt(randomBytes(32).toString('base64')),
			nodeId: vol.nodeId,
			createdBy,
			createdAt: now,
			updatedAt: now
		})
		.returning()
		.get();
}

/** Whether a backup or restore of the volume is waiting or running. */
export function hasActiveJob(db: DbOrTx, volumeId: string) {
	const busy = ['pending', 'running'] as const;
	const backups = db
		.select({ id: backup.id, status: backup.status })
		.from(backup)
		.where(eq(backup.volumeId, volumeId))
		.all();
	if (backups.some((b) => busy.includes(b.status as (typeof busy)[number]))) return true;
	if (!backups.length) return false;
	return !!db
		.select({ id: restore.id })
		.from(restore)
		.where(
			and(
				inArray(
					restore.backupId,
					backups.map((b) => b.id)
				),
				inArray(restore.status, [...busy])
			)
		)
		.get();
}

/** Its data is on its way to another node: until it's there, it can't be backed up or replaced. */
export function isMoving(db: DbOrTx, volumeId: string) {
	return !!db
		.select({ id: serviceMove.id })
		.from(serviceMove)
		.where(
			and(eq(serviceMove.volumeId, volumeId), inArray(serviceMove.status, ['copying', 'switching']))
		)
		.get();
}

/** Refuses a backup or restore while something else has the volume. */
function requireFree(db: DbOrTx, volumeId: string) {
	if (hasActiveJob(db, volumeId)) {
		throw new AppError('conflict', 'A backup or restore of this volume is already running');
	}
	if (isMoving(db, volumeId)) {
		throw new AppError('conflict', 'This volume is moving to another node; try again once it has');
	}
}

export function backUp(ctx: Ctx, volumeId: string): Backup {
	const { volume: vol, service: svc, projectId } = requireVolume(ctx, volumeId);
	const target = loadTarget(ctx.db, ctx.secrets, ctx.organizationId);
	if (!target) {
		throw new AppError(
			'conflict',
			storageWaiting(ctx.db, ctx.secrets, ctx.organizationId) ??
				'Set up backup storage in Settings first'
		);
	}
	if (!vol.nodeId) throw new AppError('conflict', 'Deploy the service before backing it up');
	const unreachable = unreachableFrom(ctx.db, target, vol.nodeId);
	if (unreachable) throw new AppError('conflict', unreachable);
	requireFree(ctx.db, volumeId);
	const row = createBackup(
		ctx.db,
		ctx.secrets,
		vol,
		svc,
		ctx.organizationId,
		'manual',
		ctx.userId,
		target.prefix
	);
	notifyNodes();
	publish({ type: 'backups', projectId });
	return backupDto(row);
}

function requireBackup(ctx: Ctx, id: string) {
	const row = ctx.db
		.select({ backup })
		.from(backup)
		.where(and(eq(backup.id, id), eq(backup.organizationId, ctx.organizationId)))
		.get();
	if (!row) throw notFound('Backup');
	return { ...requireVolume(ctx, row.backup.volumeId), backup: row.backup };
}

/** Restores a backup into its volume, replacing what is there. */
export function restoreBackup(ctx: Ctx, id: string): Backup {
	const { backup: row, projectId } = requireBackup(ctx, id);
	if (row.status !== 'succeeded')
		throw new AppError('conflict', 'Only finished backups can be restored');
	requireFree(ctx.db, row.volumeId);
	const created = ctx.db
		.insert(restore)
		.values({ id: newId('restore'), backupId: id, status: 'pending', createdBy: ctx.userId })
		.returning()
		.get();
	notifyNodes();
	publish({ type: 'backups', projectId });
	return backupDto(row, created);
}

/** Deletes a backup and its object in the bucket. */
export async function removeBackup(ctx: Ctx, id: string, fetcher: typeof fetch = fetch) {
	const { backup: row, projectId } = requireBackup(ctx, id);
	if (row.status === 'pending' || row.status === 'running') {
		throw new AppError('conflict', 'Wait for the backup to finish');
	}
	await deleteObject(ctx.db, ctx.secrets, row, fetcher, isLocal(ctx.settings.baseDomain));
	ctx.db.delete(backup).where(eq(backup.id, id)).run();
	publish({ type: 'backups', projectId });
}
