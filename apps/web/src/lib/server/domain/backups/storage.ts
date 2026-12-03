import type { BackupStorage, SaveBackupStorage } from '@tramline/contracts';
import { SaveBackupStorage as SaveSchema } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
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
import { backupStorage, type backup } from '../../db/schema';
import { isInstallAdmin } from '../admins';
import { requireManager } from '../access';
import type { Ctx } from '../context';
import { isLocal } from '../domains';

type BackupRow = typeof backup.$inferSelect;

export function getStorage(ctx: Ctx): BackupStorage | null {
	const row = ctx.db
		.select()
		.from(backupStorage)
		.where(eq(backupStorage.organizationId, ctx.organizationId))
		.get();
	if (!row) return null;
	const { endpoint, region, bucket, prefix, accessKeyId, pathStyle } = row;
	return { endpoint, region, bucket, prefix, accessKeyId, pathStyle };
}

export function saveStorage(ctx: Ctx, input: SaveBackupStorage): BackupStorage {
	requireManager(ctx, 'configure backups');
	const parsed = SaveSchema.parse(input);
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
		.select({ secret: backupStorage.secretAccessKey })
		.from(backupStorage)
		.where(eq(backupStorage.organizationId, ctx.organizationId))
		.get();
	if (!parsed.secretAccessKey && !existing) {
		throw new AppError('validation_failed', 'Secret access key is required');
	}
	const { secretAccessKey, ...values } = parsed;
	const secret = secretAccessKey ? ctx.secrets.encrypt(secretAccessKey) : existing!.secret;
	ctx.db
		.insert(backupStorage)
		.values({ organizationId: ctx.organizationId, ...values, secretAccessKey: secret })
		.onConflictDoUpdate({
			target: backupStorage.organizationId,
			set: { ...values, secretAccessKey: secret }
		})
		.run();
	return getStorage(ctx)!;
}

export function removeStorage(ctx: Ctx) {
	requireManager(ctx, 'configure backups');
	ctx.db.delete(backupStorage).where(eq(backupStorage.organizationId, ctx.organizationId)).run();
}

/** The organization's bucket with its secret decrypted, or null when backups aren't set up. */
export function loadTarget(
	db: DbOrTx,
	secrets: Secrets,
	organizationId: string
): (S3Target & { prefix: string }) | null {
	const row = db
		.select()
		.from(backupStorage)
		.where(eq(backupStorage.organizationId, organizationId))
		.get();
	return row ? { ...row, secretAccessKey: secrets.decrypt(row.secretAccessKey) } : null;
}

/** Writes and deletes a small object, so a misconfigured bucket shows up now, not at 3am. */
export async function testStorage(ctx: Ctx, fetcher: typeof fetch = fetch) {
	requireManager(ctx, 'configure backups');
	const target = loadTarget(ctx.db, ctx.secrets, ctx.organizationId);
	if (!target) throw new AppError('conflict', 'Save the backup storage first');
	const key = [target.prefix, 'tramline', '.connection-test'].filter(Boolean).join('/');
	const allowPrivate = isInstallAdmin(ctx) || isLocal(ctx.settings.baseDomain);
	try {
		await assertSafeS3Destination(target.endpoint, {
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
	const target = loadTarget(db, secrets, row.organizationId);
	if (!target) throw new AppError('conflict', 'Backup storage is not set up any more');
	// Allow private LAN here since saveStorage already gated non-admin private IPs,
	// while still enforcing loopback/metadata/mesh SSRF blocking.
	await assertSafeS3Destination(target.endpoint, {
		allowPrivate: true,
		allowLoopback,
		resolve: fetcher === fetch
	});
	const response = await fetcher(presign(target, 'DELETE', row.objectKey, { expiresIn: 60 }), {
		method: 'DELETE',
		redirect: 'error',
		signal: AbortSignal.timeout(15_000)
	});
	if (!response.ok && response.status !== 404) {
		throw new AppError('conflict', await s3Error(response, 'Deleting'));
	}
}
