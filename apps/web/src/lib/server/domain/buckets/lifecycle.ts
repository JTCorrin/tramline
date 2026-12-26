import type { BucketInfo, BucketReport, BucketStorage, DesiredBucket } from '@tramline/contracts';
import { and, eq, inArray, isNotNull, isNull, notInArray, type SQL } from 'drizzle-orm';
import { AppError } from '../../api/errors';
import { getAdapter } from '../../adapters/registry';
import type { Secrets } from '../../crypto';
import type { DbOrTx } from '../../db/client';
import {
	adapterAccount,
	backupStorage,
	bucket,
	bucketKey,
	bucketStorage,
	container,
	deployment,
	environment,
	service
} from '../../db/schema';
import { newId } from '../../ids';
import { bucketCosts } from '../../prices/storage';
import { requireInstallAdmin } from '../admins';
import type { Ctx } from '../context';
import { privateDomain } from '../resolve';
import {
	BACKUPS_KEY,
	BROWSER_KEY,
	BROWSER_KEY_IDLE_MS,
	bucketName,
	GARAGE_REGION,
	GARAGE_S3_PORT,
	garageKey,
	grantOf,
	parseGrant,
	withKeys
} from './names';

export { garageConfig, garageVariables, grantsIn } from './names';

type BucketRow = typeof bucket.$inferSelect;
type KeyRow = typeof bucketKey.$inferSelect;
type ServiceRow = Pick<typeof service.$inferSelect, 'id' | 'name' | 'kind'>;

/** Deployments whose containers may be running, or are about to. */
const LIVE = ['queued', 'building', 'deploying', 'active', 'crashed'] as const;

/** Where a bucket service's buckets live: an account and region, or null for self-hosted. */
export function storageOf(db: DbOrTx, serviceId: string) {
	return (
		db
			.select({
				accountId: bucketStorage.accountId,
				region: bucketStorage.region,
				adapter: adapterAccount.adapter,
				accountName: adapterAccount.name
			})
			.from(bucketStorage)
			.innerJoin(adapterAccount, eq(adapterAccount.id, bucketStorage.accountId))
			.where(eq(bucketStorage.serviceId, serviceId))
			.get() ?? null
	);
}

/** An adapter's object storage, if it has one on this install. */
const storageAdapter = (adapterId: string) => getAdapter(adapterId)?.storage;

/**
 * Checks where a new bucket service's buckets would live, before it's made:
 * on a compute account (an install admin's to use) whose adapter has object
 * storage, in one of its regions.
 */
export function checkStorage(ctx: Ctx, storage: BucketStorage) {
	requireInstallAdmin(ctx, 'put buckets on a compute account');
	const account = ctx.db
		.select()
		.from(adapterAccount)
		.where(eq(adapterAccount.id, storage.accountId))
		.get();
	if (!account) throw new AppError('not_found', 'Account not found');
	if (!storageAdapter(account.adapter)) {
		throw new AppError('validation_failed', `${account.name} can't make buckets`);
	}
}

/**
 * A bucket's variables in an environment, which every service referencing
 * it gets the same: its endpoint, name and region. Keys are per service
 * (see `resolveVariables`).
 */
export function bucketVariables(
	db: DbOrTx,
	svc: ServiceRow,
	env: { id: string; name: string }
): Record<string, string> | undefined {
	if (svc.kind !== 'bucket') return undefined;
	const name = bucketName(svc.id, env.id);
	const storage = storageOf(db, svc.id);
	if (!storage) {
		return {
			S3_ENDPOINT: `http://${privateDomain(svc.name, env.name)}:${GARAGE_S3_PORT}`,
			S3_BUCKET: name,
			S3_REGION: GARAGE_REGION,
			S3_FORCE_PATH_STYLE: 'true'
		};
	}
	const adapter = storageAdapter(storage.adapter);
	return {
		S3_ENDPOINT: adapter?.endpoint(storage.region) ?? '',
		S3_BUCKET: name,
		S3_REGION: storage.region,
		S3_FORCE_PATH_STYLE: 'false'
	};
}

/**
 * Gives each bucket service an environment deploys its bucket there, made
 * from then on: by the agent (self-hosted) or the provider (see `jobs.ts`).
 */
export function ensureBuckets(tx: DbOrTx, environmentId: string, services: ServiceRow[]) {
	for (const svc of services) {
		if (svc.kind !== 'bucket') continue;
		const found = tx
			.select({ id: bucket.id })
			.from(bucket)
			.where(and(eq(bucket.serviceId, svc.id), eq(bucket.environmentId, environmentId)))
			.get();
		if (found) continue;
		const storage = storageOf(tx, svc.id);
		tx.insert(bucket)
			.values({
				id: newId('bucket'),
				serviceId: svc.id,
				environmentId,
				name: bucketName(svc.id, environmentId),
				accountId: storage?.accountId ?? null,
				region: storage?.region ?? GARAGE_REGION,
				status: 'creating'
			})
			.run();
	}
}

const bucketIn = (db: DbOrTx, serviceId: string, environmentId: string) =>
	db
		.select()
		.from(bucket)
		.where(and(eq(bucket.serviceId, serviceId), eq(bucket.environmentId, environmentId)))
		.get();

/** The key a grant uses now: the newest one not being revoked. */
function currentKey(db: DbOrTx, bucketId: string, serviceId: string) {
	return db
		.select()
		.from(bucketKey)
		.where(
			and(
				eq(bucketKey.bucketId, bucketId),
				eq(bucketKey.serviceId, serviceId),
				inArray(bucketKey.status, ['pending', 'active', 'failed'])
			)
		)
		.orderBy(bucketKey.createdAt)
		.all()
		.at(-1);
}

/**
 * The deploy's credentials step, before it's placed: the keys its variables
 * use, made if they don't exist yet. Returns why it has to wait, or null
 * once every key is ready: loaded into Garage, or made by the provider.
 */
export function credentialsWaiting(
	db: DbOrTx,
	dep: { environmentId: string; bucketGrants: string[] }
): string | null {
	const waiting: string[] = [];
	for (const grant of dep.bucketGrants ?? []) {
		const { bucketServiceId, serviceId } = parseGrant(grant);
		const name =
			db.select({ name: service.name }).from(service).where(eq(service.id, bucketServiceId)).get()
				?.name ?? 'a bucket';
		const row = bucketIn(db, bucketServiceId, dep.environmentId);
		if (!row || row.status === 'deleting') {
			waiting.push(`${name} to be deployed in this environment`);
			continue;
		}
		let key = currentKey(db, row.id, serviceId);
		if (!key) {
			// made by the bucket job: here (self-hosted) or by the provider
			key = db
				.insert(bucketKey)
				.values({ id: newId('bucketKey'), bucketId: row.id, serviceId, status: 'pending' })
				.returning()
				.get();
		}
		if (key.status === 'active') continue;
		waiting.push(
			key.status === 'failed'
				? `a key to ${name} (${key.error ?? 'making it failed'}; trying again)`
				: `a key to ${name}`
		);
	}
	return waiting.length ? `Getting credentials: waiting for ${waiting.join(', ')}` : null;
}

/**
 * Makes the keys self-hosted buckets' deployments are waiting for, which the
 * agent then loads into Garage. Returns whether it made any.
 */
export function makeGarageKeys(db: DbOrTx, secrets: Secrets) {
	const rows = db
		.select({ id: bucketKey.id })
		.from(bucketKey)
		.innerJoin(bucket, eq(bucket.id, bucketKey.bucketId))
		.where(
			and(eq(bucketKey.status, 'pending'), isNull(bucketKey.accessKeyId), isNull(bucket.accountId))
		)
		.all();
	for (const { id } of rows) {
		const made = garageKey();
		db.update(bucketKey)
			.set({ accessKeyId: made.accessKeyId, secretKey: secrets.encrypt(made.secretKey) })
			.where(eq(bucketKey.id, id))
			.run();
	}
	return rows.length > 0;
}

/** The keys in use in an environment, by grant, decrypted: what stand-ins are replaced with. */
export function activeKeys(db: DbOrTx, secrets: Secrets, environmentId: string) {
	const rows = db
		.select({ key: bucketKey, bucketServiceId: bucket.serviceId })
		.from(bucketKey)
		.innerJoin(bucket, eq(bucket.id, bucketKey.bucketId))
		.where(and(eq(bucket.environmentId, environmentId), eq(bucketKey.status, 'active')))
		.orderBy(bucketKey.createdAt)
		.all();
	const keys = new Map<string, { accessKeyId: string; secretKey: string }>();
	for (const { key, bucketServiceId } of rows) {
		if (!key.accessKeyId || !key.secretKey) continue;
		keys.set(grantOf(bucketServiceId, key.serviceId), {
			accessKeyId: key.accessKeyId,
			secretKey: secrets.decrypt(key.secretKey)
		});
	}
	return keys;
}

/** A deployment's resolved variables with its bucket keys in place of their stand-ins. */
export function withBucketKeys(
	db: DbOrTx,
	secrets: Secrets,
	environmentId: string,
	env: Record<string, string>
) {
	let keys: Map<string, { accessKeyId: string; secretKey: string }> | undefined;
	return withKeys(env, (grant) => {
		keys ??= activeKeys(db, secrets, environmentId);
		return keys.get(grant);
	});
}

/**
 * What the agent running a self-hosted bucket's Garage loads into it: the
 * bucket, and every key not being revoked. Null for anything else.
 */
export function desiredBucket(
	db: DbOrTx,
	secrets: Secrets,
	svc: { kind: string; id: string },
	environmentId: string
): DesiredBucket | null {
	if (svc.kind !== 'bucket') return null;
	const row = bucketIn(db, svc.id, environmentId);
	if (!row || row.accountId || row.status === 'deleting') return null;
	const keys = db
		.select()
		.from(bucketKey)
		.where(and(eq(bucketKey.bucketId, row.id), inArray(bucketKey.status, ['pending', 'active'])))
		.orderBy(bucketKey.id)
		.all()
		.filter((k) => k.accessKeyId && k.secretKey)
		.map((k) => ({ id: k.accessKeyId!, secret: secrets.decrypt(k.secretKey!) }));
	return { name: row.name, keys };
}

/** How often an unchanged count of what a bucket holds is noted as still right. */
const USAGE_EVERY_MS = 60_000;

/**
 * What a node's agent found in the Garage containers it runs. Only counts
 * for a bucket whose Garage deployment is on that node.
 */
export function recordBucketReports(db: DbOrTx, nodeId: string, reports: BucketReport[]) {
	const now = new Date();
	for (const report of reports) {
		const row = db.select().from(bucket).where(eq(bucket.name, report.bucket)).get();
		if (!row || row.accountId) continue;
		const dep = db
			.select({ nodeId: deployment.nodeId, serviceId: deployment.serviceId })
			.from(deployment)
			.where(eq(deployment.id, report.deploymentId))
			.get();
		if (!dep || dep.nodeId !== nodeId || dep.serviceId !== row.serviceId) continue;

		if (row.status !== 'deleting') {
			const status = report.ready ? 'ready' : report.error ? 'failed' : row.status;
			const error = report.ready ? null : report.error;
			const counted = report.objects !== null;
			// each report repeats the last count until the agent counts again
			const stale =
				counted &&
				(report.objects !== row.objects ||
					report.bytes !== row.bytes ||
					now.getTime() - (row.usageAt?.getTime() ?? 0) >= USAGE_EVERY_MS);
			if (status !== row.status || error !== row.error || stale) {
				db.update(bucket)
					.set({
						status,
						error,
						...(counted ? { objects: report.objects, bytes: report.bytes, usageAt: now } : {})
					})
					.where(eq(bucket.id, row.id))
					.run();
			}
		}
		const loaded = new Set(report.keys);
		const keys = db.select().from(bucketKey).where(eq(bucketKey.bucketId, row.id)).all();
		for (const key of keys) {
			if (!key.accessKeyId) continue;
			if (key.status === 'pending' && loaded.has(key.accessKeyId)) {
				db.update(bucketKey)
					.set({ status: 'active', error: null })
					.where(eq(bucketKey.id, key.id))
					.run();
			} else if (key.status === 'revoking' && !loaded.has(key.accessKeyId) && report.ready) {
				// Garage no longer has it
				db.delete(bucketKey).where(eq(bucketKey.id, key.id)).run();
			}
		}
	}
}

/**
 * Keys no deployment uses any more are revoked: once nothing that could run
 * lists their grant, and the containers of the deployments that did are
 * gone. Buckets whose service or environment was deleted go too. Returns
 * whether anything changed.
 */
export function sweepBuckets(db: DbOrTx) {
	let changed = false;
	// buckets left behind by a deleted service or environment
	const services = new Set(
		db
			.select({ id: service.id })
			.from(service)
			.all()
			.map((s) => s.id)
	);
	const environments = new Set(
		db
			.select({ id: environment.id })
			.from(environment)
			.all()
			.map((e) => e.id)
	);
	for (const row of db.select().from(bucket).all()) {
		if (services.has(row.serviceId) && environments.has(row.environmentId)) continue;
		// a self-hosted bucket went with its Garage container and volume
		if (!row.accountId) db.delete(bucket).where(eq(bucket.id, row.id)).run();
		else if (row.status !== 'deleting') {
			db.update(bucket).set({ status: 'deleting' }).where(eq(bucket.id, row.id)).run();
		} else continue;
		changed = true;
	}

	const inUse = new Set<string>();
	const live = db
		.select({ environmentId: deployment.environmentId, grants: deployment.bucketGrants })
		.from(deployment)
		.where(inArray(deployment.status, [...LIVE]))
		.all();
	const running = new Set(
		db
			.select({ id: container.deploymentId })
			.from(container)
			.all()
			.map((c) => c.id)
	);
	const stopping = running.size
		? db
				.select({ environmentId: deployment.environmentId, grants: deployment.bucketGrants })
				.from(deployment)
				.where(and(notInArray(deployment.status, [...LIVE]), inArray(deployment.id, [...running])))
				.all()
		: [];
	for (const dep of [...live, ...stopping]) {
		for (const grant of dep.grants ?? []) inUse.add(`${dep.environmentId}:${grant}`);
	}

	const backupBuckets = new Set(
		db
			.select({ id: backupStorage.bucketId })
			.from(backupStorage)
			.where(isNotNull(backupStorage.bucketId))
			.all()
			.map((r) => r.id)
	);
	const keys = db
		.select({ key: bucketKey, bucket })
		.from(bucketKey)
		.innerJoin(bucket, eq(bucket.id, bucketKey.bucketId))
		.where(inArray(bucketKey.status, ['pending', 'active', 'failed']))
		.all();
	for (const { key, bucket: row } of keys) {
		// the object browser's: kept while someone browses, and the bucket's there
		// backups': kept while it's an organization's backup storage
		if (key.serviceId === BACKUPS_KEY) {
			if (row.status !== 'deleting' && backupBuckets.has(row.id)) continue;
			revoke(db, key);
			changed = true;
			continue;
		}
		if (key.serviceId === BROWSER_KEY) {
			if (row.status !== 'deleting' && Date.now() - key.updatedAt.getTime() < BROWSER_KEY_IDLE_MS) {
				continue;
			}
			revoke(db, key);
			changed = true;
			continue;
		}
		const grant = `${row.environmentId}:${grantOf(row.serviceId, key.serviceId)}`;
		if (inUse.has(grant) && row.status !== 'deleting') continue;
		revoke(db, key);
		changed = true;
	}
	return changed;
}

/** Marks a key for revoking; one never made (or never loaded) can simply go. */
function revoke(db: DbOrTx, key: KeyRow) {
	const made = key.status === 'active' || (key.status === 'pending' && !!key.accessKeyId);
	if (!made && !key.providerKeyId) {
		db.delete(bucketKey).where(eq(bucketKey.id, key.id)).run();
		return;
	}
	db.update(bucketKey)
		.set({ status: 'revoking', error: null, attempts: 0, retryAt: null })
		.where(eq(bucketKey.id, key.id))
		.run();
}

/** How a bucket service looks in one environment, for its panel. */
export function bucketInfo(
	ctx: Ctx,
	svc: ServiceRow,
	env: { id: string; name: string }
): BucketInfo {
	if (svc.kind !== 'bucket') throw new AppError('conflict', `${svc.name} isn't a bucket`);
	const variables = bucketVariables(ctx.db, svc, env)!;
	const storage = storageOf(ctx.db, svc.id);
	const row = bucketIn(ctx.db, svc.id, env.id);
	const names = new Map(
		ctx.db
			.select({ id: service.id, name: service.name })
			.from(service)
			.all()
			.map((s) => [s.id, s.name])
	);
	const keys = row
		? ctx.db
				.select()
				.from(bucketKey)
				.where(eq(bucketKey.bucketId, row.id))
				.orderBy(bucketKey.createdAt)
				.all()
		: [];
	const adapter = storage ? storageAdapter(storage.adapter) : undefined;
	return {
		serviceId: svc.id,
		environmentId: env.id,
		name: variables.S3_BUCKET!,
		location: storage
			? {
					kind: 'account',
					accountId: storage.accountId,
					accountName: storage.accountName,
					adapter: storage.adapter,
					region: storage.region
				}
			: { kind: 'self-hosted' },
		keyScope: adapter?.keyScope ?? 'service',
		status: row ? row.status : 'not-deployed',
		error: row?.error ?? null,
		endpoint: variables.S3_ENDPOINT!,
		region: variables.S3_REGION!,
		objects: row?.objects ?? null,
		bytes: row?.bytes ?? null,
		usageAt: row?.usageAt?.toISOString() ?? null,
		encryptedAtRest: adapter?.encryptedAtRest ?? false,
		cost: row?.accountId ? (bucketCosts(ctx.db).get(row.id) ?? null) : null,
		keys: keys.map((k: KeyRow) => ({
			service:
				k.serviceId === BROWSER_KEY
					? "Tramline's object browser"
					: k.serviceId === BACKUPS_KEY
						? "Tramline's backups"
						: (names.get(k.serviceId) ?? 'a deleted service'),
			status: k.status,
			error: k.error,
			createdAt: k.createdAt.toISOString()
		}))
	};
}

/**
 * Deleting a bucket service deletes its buckets, so one with objects in it
 * (or one that may have some: never counted) needs its name typed to confirm.
 */
export function confirmBucketDelete(db: DbOrTx, svc: ServiceRow, confirm: string | null) {
	if (svc.kind !== 'bucket') return;
	refuseBackupBucket(db, eq(bucket.serviceId, svc.id));
	if (confirm === svc.name) return;
	const rows: BucketRow[] = db.select().from(bucket).where(eq(bucket.serviceId, svc.id)).all();
	const objects = rows.reduce((sum, row) => sum + (row.objects ?? 0), 0);
	const uncounted = rows.some((row) => row.objects === null && row.status === 'ready');
	if (!objects && !uncounted) return;
	throw new AppError(
		'conflict',
		objects
			? `${svc.name} still has ${objects} object${objects === 1 ? '' : 's'}, which deleting it deletes too. Type its name to confirm.`
			: `${svc.name} may still have objects, which deleting it deletes too. Type its name to confirm.`
	);
}

/**
 * Refuses to delete a bucket that an organization's backups go to (by
 * deleting its service, environment or project): its backups would go too.
 */
export function refuseBackupBucket(db: DbOrTx, which: SQL | undefined) {
	const used = db
		.select({ serviceId: bucket.serviceId, name: service.name })
		.from(backupStorage)
		.innerJoin(bucket, eq(bucket.id, backupStorage.bucketId))
		.innerJoin(service, eq(service.id, bucket.serviceId))
		.where(which)
		.get();
	if (!used) return;
	throw new AppError(
		'conflict',
		`Your organization's backups go to ${used.name}, and deleting it would delete them: choose other backup storage in Settings first`
	);
}
