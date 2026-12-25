import type { BackupStorage, CanvasBucket, SaveAnyBackupStorage } from '@tramline/contracts';
import { SaveAnyBackupStorage as SaveSchema } from '@tramline/contracts';
import { and, eq } from 'drizzle-orm';
import { AppError } from '../../api/errors';
import {
	assertSafeS3Destination,
	assertSafeS3Endpoint,
	objectUrl,
	presign,
	s3ErrorCode,
	type S3Target
} from '../../backups/s3';
import type { Secrets } from '../../crypto';
import type { DbOrTx } from '../../db/client';
import {
	backupStorage,
	bucket,
	environment,
	node,
	project,
	service,
	type backup
} from '../../db/schema';
import { isInstallAdmin } from '../admins';
import { requireInstance, requireManager } from '../access';
import { bucketVariables } from '../buckets/lifecycle';
import { BACKUPS_KEY } from '../buckets/names';
import { ensureKey, liveGarage, reach, type Ready, type Waiting } from '../buckets/objects';
import { deleteObjects as deleteS3Objects, putObject } from '../buckets/s3-objects';
import type { Ctx } from '../context';
import { isLocal } from '../domains';

type BackupRow = typeof backup.$inferSelect;
type StorageRow = typeof backupStorage.$inferSelect;

/** Where backups go: an S3 bucket, the folder in it, and (for a canvas bucket) how it's reached. */
export type BackupTarget = S3Target & {
	prefix: string;
	/** A canvas bucket's: its environment, and its Garage's node when self-hosted. */
	canvas: {
		serviceId: string;
		environmentId: string;
		/** The node running its Garage, for a self-hosted bucket. */
		garage: { deploymentId: string; nodeId: string } | null;
	} | null;
};

/** A canvas bucket, with what it belongs to; null once it's gone. */
function canvasRows(db: DbOrTx, bucketId: string) {
	return (
		db
			.select({ bucket, service, environment, project })
			.from(bucket)
			.innerJoin(service, eq(service.id, bucket.serviceId))
			.innerJoin(environment, eq(environment.id, bucket.environmentId))
			.innerJoin(project, eq(project.id, service.projectId))
			.where(eq(bucket.id, bucketId))
			.get() ?? null
	);
}

type CanvasRows = NonNullable<ReturnType<typeof canvasRows>>;

const describe = (c: CanvasRows): CanvasBucket => ({
	serviceId: c.service.id,
	environmentId: c.environment.id,
	label: `${c.project.name} / ${c.service.name} (${c.environment.name})`,
	selfHosted: c.bucket.accountId === null
});

function storageRow(db: DbOrTx, organizationId: string): StorageRow | null {
	const row = db
		.select()
		.from(backupStorage)
		.where(eq(backupStorage.organizationId, organizationId))
		.get();
	// a canvas bucket that has since gone: nothing to back up to
	if (!row || (!row.bucketId && !row.endpoint)) return null;
	return row;
}

/** Why a canvas bucket can't take backups yet, or its target. */
function canvasTarget(
	db: DbOrTx,
	secrets: Secrets,
	row: StorageRow & { bucketId: string }
): BackupTarget | Waiting {
	const c = canvasRows(db, row.bucketId);
	if (!c) return { waiting: 'The bucket is gone' };
	const { bucket: b, service: svc, environment: env } = c;
	if (b.status !== 'ready') {
		return {
			waiting:
				b.status === 'failed'
					? `${svc.name} failed: ${b.error ?? 'see its Bucket tab'}`
					: `${svc.name} isn't ready in ${env.name} yet`
		};
	}
	const key = ensureKey(db, b.id, BACKUPS_KEY);
	if (key.status !== 'active' || !key.accessKeyId || !key.secretKey) {
		return { waiting: `${svc.name}'s key for backups is being made` };
	}
	const variables = bucketVariables(db, svc, env)!;
	let garage: { deploymentId: string; nodeId: string } | null = null;
	if (b.accountId === null) {
		const live = liveGarage(db, svc.id, env.id);
		if (!live?.nodeId) return { waiting: `${svc.name}'s Garage isn't running in ${env.name}` };
		garage = { deploymentId: live.id, nodeId: live.nodeId };
	}
	return {
		// a self-hosted bucket's private name: it answers on its environment's network
		endpoint: variables.S3_ENDPOINT!,
		region: variables.S3_REGION!,
		bucket: b.name,
		accessKeyId: key.accessKeyId,
		secretAccessKey: secrets.decrypt(key.secretKey),
		pathStyle: variables.S3_FORCE_PATH_STYLE === 'true',
		prefix: row.prefix,
		canvas: { serviceId: svc.id, environmentId: env.id, garage }
	};
}

export function getStorage(ctx: Ctx): BackupStorage | null {
	const row = storageRow(ctx.db, ctx.organizationId);
	if (!row) return null;
	if (row.bucketId) {
		const c = canvasRows(ctx.db, row.bucketId)!;
		const target = canvasTarget(ctx.db, ctx.secrets, { ...row, bucketId: row.bucketId });
		const variables = bucketVariables(ctx.db, c.service, c.environment)!;
		return {
			endpoint: variables.S3_ENDPOINT ?? '',
			region: variables.S3_REGION ?? '',
			bucket: c.bucket.name,
			prefix: row.prefix,
			accessKeyId: '',
			pathStyle: variables.S3_FORCE_PATH_STYLE === 'true',
			canvasBucket: describe(c),
			waiting: 'waiting' in target ? target.waiting : null
		};
	}
	const { endpoint, region, bucket: name, prefix, accessKeyId, pathStyle } = row;
	return {
		endpoint,
		region,
		bucket: name,
		prefix,
		accessKeyId,
		pathStyle,
		canvasBucket: null,
		waiting: null
	};
}

/** The organization's bucket services, each in each environment, that backups could go to. */
export function canvasBuckets(ctx: Ctx): CanvasBucket[] {
	return ctx.db
		.select({ bucket, service, environment, project })
		.from(bucket)
		.innerJoin(service, eq(service.id, bucket.serviceId))
		.innerJoin(environment, eq(environment.id, bucket.environmentId))
		.innerJoin(project, eq(project.id, service.projectId))
		.where(eq(project.organizationId, ctx.organizationId))
		.all()
		.filter((c) => c.bucket.status !== 'deleting')
		.map(describe)
		.sort((a, b) => a.label.localeCompare(b.label));
}

export function saveStorage(ctx: Ctx, input: SaveAnyBackupStorage): BackupStorage {
	requireManager(ctx, 'configure backups');
	const parsed = SaveSchema.parse(input);
	if ('canvasBucket' in parsed) {
		const { serviceId, environmentId } = parsed.canvasBucket;
		const { service: svc, environment: env } = requireInstance(ctx, serviceId, environmentId);
		if (svc.kind !== 'bucket')
			throw new AppError('validation_failed', `${svc.name} isn't a bucket`);
		const row = ctx.db
			.select()
			.from(bucket)
			.where(and(eq(bucket.serviceId, svc.id), eq(bucket.environmentId, env.id)))
			.get();
		if (!row || row.status === 'deleting') {
			throw new AppError(
				'validation_failed',
				`${svc.name} isn't made in ${env.name} yet: deploy it first`
			);
		}
		// its key, made by the bucket jobs like a service's
		ensureKey(ctx.db, row.id, BACKUPS_KEY);
		const values = {
			endpoint: '',
			region: '',
			bucket: '',
			prefix: parsed.prefix,
			accessKeyId: '',
			secretAccessKey: '',
			pathStyle: false,
			allowPrivate: false,
			bucketId: row.id
		};
		ctx.db
			.insert(backupStorage)
			.values({ organizationId: ctx.organizationId, ...values })
			.onConflictDoUpdate({ target: backupStorage.organizationId, set: values })
			.run();
		return getStorage(ctx)!;
	}
	const allowPrivate = isInstallAdmin(ctx) || isLocal(ctx.settings.baseDomain);
	try {
		assertSafeS3Endpoint(parsed.endpoint, {
			allowPrivate,
			allowLoopback: isLocal(ctx.settings.baseDomain)
		});
	} catch (error) {
		throw new AppError(
			'validation_failed',
			error instanceof Error ? error.message : 'Invalid S3 endpoint'
		);
	}
	const existing = ctx.db
		.select({
			secret: backupStorage.secretAccessKey,
			bucketId: backupStorage.bucketId,
			endpoint: backupStorage.endpoint,
			allowPrivate: backupStorage.allowPrivate
		})
		.from(backupStorage)
		.where(eq(backupStorage.organizationId, ctx.organizationId))
		.get();
	// a canvas bucket's (empty) secret is no secret to keep
	const kept = existing && !existing.bucketId && existing.secret ? existing.secret : null;
	if (!parsed.secretAccessKey && !kept) {
		throw new AppError('validation_failed', 'Secret access key is required');
	}
	const { secretAccessKey, ...rest } = parsed;
	const values = {
		...rest,
		// an admin's approval lasts while the endpoint stays the same
		allowPrivate:
			allowPrivate || (!!existing?.allowPrivate && existing.endpoint === parsed.endpoint)
	};
	const secret = secretAccessKey ? ctx.secrets.encrypt(secretAccessKey) : kept!;
	ctx.db
		.insert(backupStorage)
		.values({
			organizationId: ctx.organizationId,
			...values,
			secretAccessKey: secret,
			bucketId: null
		})
		.onConflictDoUpdate({
			target: backupStorage.organizationId,
			set: { ...values, secretAccessKey: secret, bucketId: null }
		})
		.run();
	return getStorage(ctx)!;
}

export function removeStorage(ctx: Ctx) {
	requireManager(ctx, 'configure backups');
	ctx.db.delete(backupStorage).where(eq(backupStorage.organizationId, ctx.organizationId)).run();
}

/**
 * The organization's bucket with its secret decrypted, or null when backups
 * can't go anywhere: not set up, or a canvas bucket that isn't ready.
 */
export function loadTarget(
	db: DbOrTx,
	secrets: Secrets,
	organizationId: string
): BackupTarget | null {
	const row = storageRow(db, organizationId);
	if (!row) return null;
	if (row.bucketId) {
		const target = canvasTarget(db, secrets, { ...row, bucketId: row.bucketId });
		return 'waiting' in target ? null : target;
	}
	return { ...row, secretAccessKey: secrets.decrypt(row.secretAccessKey), canvas: null };
}

/** Why backups can't go to the organization's storage now, or null if they can. */
export function storageWaiting(db: DbOrTx, secrets: Secrets, organizationId: string) {
	const row = storageRow(db, organizationId);
	if (!row) return 'Set up backup storage in Settings first';
	if (!row.bucketId) return null;
	const target = canvasTarget(db, secrets, { ...row, bucketId: row.bucketId });
	return 'waiting' in target ? `Backups can't go to the bucket yet: ${target.waiting}` : null;
}

/**
 * A warning for a volume whose backups go to a self-hosted bucket whose
 * Garage runs on the volume's own node: losing the node loses both.
 */
export function sameNodeWarning(db: DbOrTx, organizationId: string, nodeId: string | null) {
	if (!nodeId) return null;
	const row = storageRow(db, organizationId);
	const c = row?.bucketId ? canvasRows(db, row.bucketId) : null;
	if (!c || c.bucket.accountId !== null) return null;
	if (liveGarage(db, c.service.id, c.environment.id)?.nodeId !== nodeId) return null;
	return `Backups go to ${c.service.name} (${c.environment.name}), whose Garage runs on the same node as this volume: if the node is lost, its backups are too. Choose a bucket on another node, or a provider's, in Settings.`;
}

/**
 * Why a node can't send backups to a self-hosted target (its agent is too
 * old to reach a bucket on an environment network), or null if it can.
 */
export function unreachableFrom(db: DbOrTx, target: BackupTarget, nodeId: string) {
	if (!target.canvas?.garage) return null;
	const info = db.select({ info: node.info }).from(node).where(eq(node.id, nodeId)).get()?.info;
	return info?.features?.includes('bucket-relay')
		? null
		: "This volume's node has an older agent, which can't reach a self-hosted bucket: update its agent";
}

/** The control plane's own way to a canvas bucket: to its provider, or through its node. */
function canvasClient(db: DbOrTx, secrets: Secrets, bucketId: string): Ready | Waiting {
	const c = canvasRows(db, bucketId);
	if (!c) return { waiting: 'The bucket is gone' };
	const key = ensureKey(db, bucketId, BACKUPS_KEY);
	return reach(db, secrets, {
		row: c.bucket,
		key,
		svc: c.service,
		env: c.environment,
		purpose: 'back up to it'
	});
}

/** Writes and deletes a small object, so a misconfigured bucket shows up now, not at 3am. */
export async function testStorage(ctx: Ctx, fetcher: typeof fetch = fetch) {
	requireManager(ctx, 'configure backups');
	const row = storageRow(ctx.db, ctx.organizationId);
	if (row?.bucketId) {
		const key = [row.prefix, 'tramline', '.connection-test'].filter(Boolean).join('/');
		const client = canvasClient(ctx.db, ctx.secrets, row.bucketId);
		if ('waiting' in client)
			throw new AppError('conflict', `${client.waiting}. Try again in a moment.`);
		await putObject(client.send, client.target, key, Buffer.from('tramline'), 'text/plain');
		await deleteS3Objects(client.send, client.target, [key]);
		return { ok: true };
	}
	const target = loadTarget(ctx.db, ctx.secrets, ctx.organizationId);
	if (!target) throw new AppError('conflict', 'Save the backup storage first');
	const key = [target.prefix, 'tramline', '.connection-test'].filter(Boolean).join('/');
	const allowPrivate = isInstallAdmin(ctx) || isLocal(ctx.settings.baseDomain);
	try {
		// the host each request goes to: with virtual-hosted buckets, `<bucket>.<endpoint host>`
		await assertSafeS3Destination(objectUrl(target, key).origin, {
			allowPrivate,
			allowLoopback: isLocal(ctx.settings.baseDomain),
			resolve: fetcher === fetch
		});
		const put = await fetcher(presign(target, 'PUT', key, { expiresIn: 60 }), {
			method: 'PUT',
			body: 'tramline',
			redirect: 'error',
			signal: AbortSignal.timeout(15_000)
		});
		if (!put.ok) throw new Error(await s3Error(put, 'Writing'));
		const del = await fetcher(presign(target, 'DELETE', key, { expiresIn: 60 }), {
			method: 'DELETE',
			redirect: 'error',
			signal: AbortSignal.timeout(15_000)
		});
		if (!del.ok && del.status !== 404) throw new Error(await s3Error(del, 'Deleting'));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new AppError('conflict', `${objectUrl(target, key).host}: ${reason}`);
	}
	return { ok: true };
}

export async function s3Error(response: Response, action: string) {
	const body = await response.text().catch(() => '');
	const code = s3ErrorCode(body);
	return `${action} a test object failed: HTTP ${response.status}${code ? ` ${code}` : ''}`;
}

export async function deleteObject(
	db: DbOrTx,
	secrets: Secrets,
	row: BackupRow,
	fetcher: typeof fetch,
	/** A local install, whose storage may be on loopback (a MinIO next to Tramline). */
	allowLoopback = false
) {
	if (row.status !== 'succeeded') return;
	const storage = storageRow(db, row.organizationId);
	if (storage?.bucketId) {
		const client = canvasClient(db, secrets, storage.bucketId);
		if ('waiting' in client) throw new AppError('conflict', client.waiting);
		await deleteS3Objects(client.send, client.target, [row.objectKey]);
		return;
	}
	const target = loadTarget(db, secrets, row.organizationId);
	if (!target) throw new AppError('conflict', 'Backup storage is not set up any more');
	// a name saved as a public address can point somewhere else by now, so where it goes is
	// checked again, and only an install admin's endpoint may be on the LAN
	try {
		await assertSafeS3Destination(objectUrl(target, row.objectKey).origin, {
			allowPrivate: storage?.allowPrivate || allowLoopback,
			allowLoopback,
			resolve: fetcher === fetch
		});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new AppError(
			'conflict',
			`Couldn't delete the backup from its storage: ${reason}. If the storage is on your own network, an install admin has to save its settings once more.`
		);
	}
	const response = await fetcher(presign(target, 'DELETE', row.objectKey, { expiresIn: 60 }), {
		method: 'DELETE',
		redirect: 'error',
		signal: AbortSignal.timeout(15_000)
	});
	if (!response.ok && response.status !== 404) {
		throw new AppError('conflict', await s3Error(response, 'Deleting'));
	}
}
