import type {
	BackupVia,
	DesiredBackup,
	DesiredDrill,
	DesiredRestore,
	DesiredState,
	JobReport
} from '@tramline/contracts';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { presign } from '../../backups/s3';
import type { Secrets } from '../../crypto';
import type { DbOrTx } from '../../db/client';
import {
	backup,
	backupStorage,
	bucket,
	deployment,
	drill,
	project,
	restore,
	service,
	volume
} from '../../db/schema';
import { publish } from '../../events';
import { linkName } from '../../nodes/mesh';
import { containerName, networkName, RUNNING_STATUSES } from '../../nodes/names';
import { GARAGE_S3_PORT } from '../buckets/names';
import { volumeName } from '../../nodes/volumes';
import type { BackupRow, VolumeRow } from './records';
import { loadTarget, type BackupTarget } from './storage';

/** Presigned URLs live this long; a backup that takes longer is retried by the schedule. */
export const URL_TTL_SECONDS = 6 * 3600;

/** Running deployments per service instance (`serviceId:environmentId`), newest first. */
function liveDeployments(db: DbOrTx, volumes: VolumeRow[]) {
	const serviceIds = [...new Set(volumes.map((v) => v.serviceId).filter((id) => id !== null))];
	const live = serviceIds.length
		? db
				.select()
				.from(deployment)
				.where(
					and(
						inArray(deployment.serviceId, serviceIds),
						inArray(deployment.status, [...RUNNING_STATUSES])
					)
				)
				.orderBy(desc(deployment.createdAt), desc(deployment.id))
				.all()
		: [];
	return Map.groupBy(live, (d) => `${d.serviceId}:${d.environmentId}`);
}

/**
 * The node's pending backups and restores, without their URLs and keys: those
 * are added by `attachBackupUrls` after the revision is computed, so fresh
 * signatures don't wake every agent.
 */
export function backupJobs(db: DbOrTx, nodeId: string) {
	const backups = db
		.select({ backup, volume })
		.from(backup)
		.innerJoin(volume, eq(backup.volumeId, volume.id))
		.where(and(eq(volume.nodeId, nodeId), inArray(backup.status, ['pending', 'running'])))
		.orderBy(backup.id)
		.all();
	const restores = db
		.select({ restore, backup, volume })
		.from(restore)
		.innerJoin(backup, eq(restore.backupId, backup.id))
		.innerJoin(volume, eq(backup.volumeId, volume.id))
		.where(and(eq(volume.nodeId, nodeId), inArray(restore.status, ['pending', 'running'])))
		.orderBy(restore.id)
		.all();
	const drills = db
		.select({ drill, backup, volume })
		.from(drill)
		.innerJoin(backup, eq(drill.backupId, backup.id))
		.innerJoin(volume, eq(backup.volumeId, volume.id))
		.where(and(eq(volume.nodeId, nodeId), inArray(drill.status, ['pending', 'running'])))
		.orderBy(drill.id)
		.all();
	const deployments = liveDeployments(db, [
		...backups.map((r) => r.volume),
		...restores.map((r) => r.volume),
		...drills.map((r) => r.volume)
	]);
	const live = (vol: VolumeRow) => deployments.get(`${vol.serviceId}:${vol.environmentId}`) ?? [];
	// a native dump needs the newest running deployment; a restore stops every one using the volume
	const running = (vol: VolumeRow) => {
		const dep = live(vol).find((d) => d.status === 'active' || d.status === 'crashed');
		return dep ? containerName(dep.id, 0) : null;
	};

	const desiredBackups: DesiredBackup[] = backups.map(({ backup: b, volume: v }) => ({
		id: b.id,
		kind: b.kind,
		container: b.kind === 'volume' ? null : running(v),
		volume: volumeName(v.id),
		url: null,
		key: null,
		via: null
	}));
	const desiredRestores: DesiredRestore[] = restores.map(
		({ restore: r, backup: b, volume: v }) => ({
			id: r.id,
			kind: b.kind,
			container: b.kind === 'volume' ? null : running(v),
			stop:
				b.kind === 'volume'
					? live(v).flatMap((d) =>
							Array.from({ length: d.config.deploy.replicas }, (_, i) => containerName(d.id, i))
						)
					: [],
			volume: volumeName(v.id),
			url: null,
			key: null,
			via: null
		})
	);
	// a Postgres drill restores into the same image the service runs
	const image = (vol: VolumeRow) => {
		const dep = live(vol)[0];
		if (!dep) return null;
		return dep.image ?? (dep.config.source?.type === 'image' ? dep.config.source.image : null);
	};
	const desiredDrills: DesiredDrill[] = drills.map(({ drill: d, backup: b, volume: v }) => ({
		id: d.id,
		kind: b.kind,
		image: b.kind === 'postgres' ? image(v) : null,
		url: null,
		key: null,
		via: null
	}));
	return { backups: desiredBackups, restores: desiredRestores, drills: desiredDrills };
}

/**
 * How a node reaches a self-hosted target: from its relay on the bucket's
 * environment network, to its Garage here or to the mesh link to it.
 */
function viaFor(target: BackupTarget, nodeId: string): BackupVia | null {
	const garage = target.canvas?.garage;
	if (!garage) return null;
	const { serviceId, environmentId } = target.canvas!;
	return {
		network: networkName(environmentId),
		container:
			garage.nodeId === nodeId
				? containerName(garage.deploymentId, 0)
				: linkName(environmentId, serviceId),
		port: GARAGE_S3_PORT
	};
}

/**
 * The environment networks a node joins for self-hosted backup storage: that
 * of each organization's backup bucket that runs on Garage, when the
 * organization has volumes here. On it, its relay reaches the bucket (and
 * the mesh links it there, when Garage runs elsewhere).
 */
export function backupNetworks(db: DbOrTx, nodeId: string): string[] {
	const targets = db
		.select({ organizationId: backupStorage.organizationId, environmentId: bucket.environmentId })
		.from(backupStorage)
		.innerJoin(bucket, eq(bucket.id, backupStorage.bucketId))
		.where(isNull(bucket.accountId))
		.all();
	if (!targets.length) return [];
	const here = new Set(
		db
			.select({ organizationId: project.organizationId })
			.from(volume)
			.innerJoin(service, eq(service.id, volume.serviceId))
			.innerJoin(project, eq(project.id, service.projectId))
			.where(eq(volume.nodeId, nodeId))
			.all()
			.map((r) => r.organizationId)
	);
	return targets.filter((t) => here.has(t.organizationId)).map((t) => networkName(t.environmentId));
}

/** Adds each job's presigned URL and decrypted key, just before the state is sent to `nodeId`. */
export function attachBackupUrls(
	db: DbOrTx,
	secrets: Secrets,
	desired: DesiredState,
	nodeId: string,
	now = new Date()
): DesiredState {
	if (!desired.backups.length && !desired.restores.length && !desired.drills.length) {
		return desired;
	}
	const drillOf = new Map(
		desired.drills.length
			? db
					.select({ id: drill.id, backupId: drill.backupId })
					.from(drill)
					.where(
						inArray(
							drill.id,
							desired.drills.map((d) => d.id)
						)
					)
					.all()
					.map((d) => [d.id, d.backupId])
			: []
	);
	const restoreOf = new Map(
		desired.restores.length
			? db
					.select({ id: restore.id, backupId: restore.backupId })
					.from(restore)
					.where(
						inArray(
							restore.id,
							desired.restores.map((r) => r.id)
						)
					)
					.all()
					.map((r) => [r.id, r.backupId])
			: []
	);
	const backupIds = [
		...new Set([...desired.backups.map((b) => b.id), ...restoreOf.values(), ...drillOf.values()])
	];
	const rows = new Map(
		backupIds.length
			? db
					.select()
					.from(backup)
					.where(inArray(backup.id, backupIds))
					.all()
					.map((row) => [row.id, row])
			: []
	);
	const targets = new Map<string, BackupTarget | null>();
	const target = (organizationId: string) => {
		if (!targets.has(organizationId))
			targets.set(organizationId, loadTarget(db, secrets, organizationId));
		return targets.get(organizationId)!;
	};
	const sign = (row: BackupRow | undefined, method: 'PUT' | 'GET') => {
		const bucket = row && target(row.organizationId);
		if (!row || !bucket) return { url: null, key: null, via: null };
		return {
			url: presign(bucket, method, row.objectKey, { expiresIn: URL_TTL_SECONDS, now }),
			key: secrets.decrypt(row.wrappedKey),
			via: viaFor(bucket, nodeId)
		};
	};
	return {
		...desired,
		backups: desired.backups.map((job) => ({ ...job, ...sign(rows.get(job.id), 'PUT') })),
		restores: desired.restores.map((job) => ({
			...job,
			...sign(rows.get(restoreOf.get(job.id) ?? ''), 'GET')
		})),
		drills: desired.drills.map((job) => ({
			...job,
			...sign(rows.get(drillOf.get(job.id) ?? ''), 'GET')
		}))
	};
}

/** A job report as sent, before defaults. */
type Reported = Pick<JobReport, 'id' | 'state'> &
	Partial<Pick<JobReport, 'size' | 'error' | 'detail'>>;

/** Applies what an agent reported about its backups, restores and drills. */
export function recordJobReports(
	db: DbOrTx,
	nodeId: string,
	reports: { backups: Reported[]; restores: Reported[]; drills?: Reported[] }
) {
	const finished = (r: Reported) => (r.state === 'running' ? null : new Date());
	let changed = false;
	// Only jobs on this node's volumes. A restore or drill runs where the volume is now, which
	// isn't where the backup was made if the service has moved since
	const mine = db
		.select({ id: backup.id })
		.from(backup)
		.innerJoin(volume, eq(backup.volumeId, volume.id))
		.where(eq(volume.nodeId, nodeId));
	for (const r of reports.backups) {
		const row = db
			.update(backup)
			.set({
				status: r.state,
				size: r.size ?? null,
				error: r.error ?? null,
				finishedAt: finished(r)
			})
			.where(
				and(
					eq(backup.id, r.id),
					eq(backup.nodeId, nodeId),
					inArray(backup.status, ['pending', 'running'])
				)
			)
			.returning({ id: backup.id })
			.get();
		if (row) changed = true;
	}
	for (const r of reports.restores) {
		const row = db
			.update(restore)
			.set({ status: r.state, error: r.error ?? null, finishedAt: finished(r) })
			.where(
				and(
					eq(restore.id, r.id),
					inArray(restore.backupId, mine),
					inArray(restore.status, ['pending', 'running'])
				)
			)
			.returning({ id: restore.id })
			.get();
		if (row) changed = true;
	}
	for (const r of reports.drills ?? []) {
		const row = db
			.update(drill)
			.set({
				status: r.state,
				detail: r.detail ?? null,
				error: r.error ?? null,
				finishedAt: finished(r)
			})
			.where(
				and(
					eq(drill.id, r.id),
					inArray(drill.backupId, mine),
					inArray(drill.status, ['pending', 'running'])
				)
			)
			.returning({ id: drill.id })
			.get();
		if (row) changed = true;
	}
	if (changed) announceAll(db);
}

/** Tells every project with backups to refresh; cheap, and backup events are rare. */
export function announceAll(db: DbOrTx) {
	const rows = db
		.select({ projectId: service.projectId })
		.from(volume)
		.innerJoin(service, eq(volume.serviceId, service.id))
		.innerJoin(backup, eq(backup.volumeId, volume.id))
		.groupBy(service.projectId)
		.all();
	for (const { projectId } of rows) publish({ type: 'backups', projectId });
}
