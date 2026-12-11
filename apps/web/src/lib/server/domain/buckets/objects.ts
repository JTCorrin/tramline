import { BUCKET_OBJECT_MAX_BYTES, type BucketObjects } from '@tramline/contracts';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { AppError } from '../../api/errors';
import { bucket, bucketKey, deployment, node } from '../../db/schema';
import { newId } from '../../ids';
import { relay } from '../../nodes/bucket-relay';
import { notifyNodes } from '../../nodes/bus';
import { containerName, networkName } from '../../nodes/names';
import { requireInstance } from '../access';
import type { Ctx } from '../context';
import type { Secrets } from '../../crypto';
import type { DbOrTx } from '../../db/client';
import type { service } from '../../db/schema';
import { bucketVariables } from './lifecycle';
import { BROWSER_KEY, GARAGE_S3_PORT } from './names';
import {
	deleteObjects as deleteS3Objects,
	getObject,
	listFolder,
	presignGet,
	putObject,
	type S3Send,
	type S3Target
} from './s3-objects';

/**
 * The object browser: a bucket's objects, a folder at a time, to download,
 * upload and delete. It uses a key of Tramline's own to the bucket (see
 * `BROWSER_KEY`), made like a service's the first time someone browses.
 * Provider buckets are reached straight from the control plane, and their
 * downloads come from the provider by presigned URL. A self-hosted bucket's
 * requests are signed here and sent by the agent of the node running its
 * Garage (see `relay`), so the control plane never connects to a node.
 */

/** Provider requests give up after this. */
const PROVIDER_TIMEOUT_MS = 60_000;

export type Waiting = { waiting: string };
export type Ready = { target: S3Target; send: S3Send; selfHosted: boolean };
type BucketRow = typeof bucket.$inferSelect;
type ServiceRow = typeof service.$inferSelect;
type KeyRow = typeof bucketKey.$inferSelect;

export const sendDirect: S3Send = async (message) => {
	let response: Response;
	try {
		response = await fetch(message.url, {
			method: message.method,
			headers: message.headers,
			body: message.body ? new Uint8Array(message.body) : undefined,
			redirect: 'error',
			signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
		});
	} catch (error) {
		throw new AppError(
			'conflict',
			`Couldn't reach the bucket: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	return {
		status: response.status,
		headers: Object.fromEntries(response.headers),
		body: Buffer.from(await response.arrayBuffer())
	};
};

/** The bucket in an environment, ready to browse, or why it isn't yet. */
function browse(ctx: Ctx, serviceId: string, environmentId: string): Ready | Waiting {
	const { service: svc, environment: env } = requireInstance(ctx, serviceId, environmentId);
	if (svc.kind !== 'bucket') throw new AppError('conflict', `${svc.name} isn't a bucket`);
	const row = ctx.db
		.select()
		.from(bucket)
		.where(and(eq(bucket.serviceId, svc.id), eq(bucket.environmentId, env.id)))
		.get();
	if (!row || row.status === 'creating') {
		return { waiting: `${svc.name} isn't made in ${env.name} yet: deploy it first` };
	}
	if (row.status === 'deleting') throw new AppError('conflict', `${svc.name} is being deleted`);
	if (row.status === 'failed') {
		throw new AppError('conflict', `${svc.name} failed: ${row.error ?? 'see its Bucket tab'}`);
	}

	// Tramline's own key to it, made by the bucket jobs like a service's
	const key = ensureKey(ctx.db, row.id, BROWSER_KEY, true);
	return reach(ctx.db, ctx.secrets, { row, key, svc, env, purpose: 'browse it' });
}

/**
 * One of Tramline's own keys to a bucket (`BROWSER_KEY`, `BACKUPS_KEY`): asked
 * for if there isn't one, which the bucket jobs then make. `touch` marks it
 * used, for a key that goes once it's idle.
 */
export function ensureKey(db: DbOrTx, bucketId: string, serviceId: string, touch = false): KeyRow {
	const key = db
		.select()
		.from(bucketKey)
		.where(
			and(
				eq(bucketKey.bucketId, bucketId),
				eq(bucketKey.serviceId, serviceId),
				inArray(bucketKey.status, ['pending', 'active', 'failed'])
			)
		)
		.orderBy(desc(bucketKey.createdAt))
		.get();
	if (key) {
		if (touch) {
			db.update(bucketKey).set({ updatedAt: new Date() }).where(eq(bucketKey.id, key.id)).run();
		}
		return key;
	}
	const made = db
		.insert(bucketKey)
		.values({ id: newId('bucketKey'), bucketId, serviceId, status: 'pending' })
		.returning()
		.get();
	notifyNodes();
	return made;
}

/**
 * How the control plane reaches a bucket with one of its keys: straight to
 * a provider, or through the agent of the node running its Garage.
 */
export function reach(
	db: DbOrTx,
	secrets: Secrets,
	{
		row,
		key,
		svc,
		env,
		purpose
	}: {
		row: BucketRow;
		key: KeyRow;
		svc: ServiceRow;
		env: { id: string; name: string };
		purpose: string;
	}
): Ready | Waiting {
	if (key.status !== 'active' || !key.accessKeyId || !key.secretKey) {
		return {
			waiting:
				key.status === 'failed'
					? `Making a key to ${purpose} failed (${key.error ?? 'no reason given'}); trying again`
					: row.accountId
						? `Getting a key to ${purpose} from the provider`
						: `Loading a key to ${purpose} into Garage`
		};
	}

	const variables = bucketVariables(db, svc, env)!;
	const credentials = {
		accessKeyId: key.accessKeyId,
		secretAccessKey: secrets.decrypt(key.secretKey)
	};
	if (row.accountId) {
		return {
			selfHosted: false,
			send: sendDirect,
			target: {
				endpoint: variables.S3_ENDPOINT!,
				bucket: row.name,
				region: variables.S3_REGION!,
				pathStyle: variables.S3_FORCE_PATH_STYLE === 'true',
				key: credentials
			}
		};
	}

	// self-hosted: the node running its Garage sends the requests
	const garage = liveGarage(db, svc.id, env.id);
	if (!garage?.nodeId) return { waiting: `${svc.name}'s Garage isn't running in ${env.name}` };
	if (!garage.info?.features?.includes('bucket-relay')) {
		throw new AppError(
			'conflict',
			"The node running this bucket's Garage has an older agent, which can't browse it: update its agent"
		);
	}
	const container = containerName(garage.id, 0);
	const nodeId = garage.nodeId;
	const send: S3Send = async (message) => {
		const reply = await relay(nodeId, {
			container,
			network: networkName(env.id),
			port: GARAGE_S3_PORT,
			method: message.method,
			path: `${message.url.pathname}${message.url.search}`,
			headers: message.headers,
			body: message.body ? message.body.toString('base64') : null
		});
		return reply;
	};
	return {
		selfHosted: true,
		send,
		target: {
			// signed for this host, which the agent sends to the container
			endpoint: `http://${container}:${GARAGE_S3_PORT}`,
			bucket: row.name,
			region: variables.S3_REGION!,
			pathStyle: true,
			key: credentials
		}
	};
}

/** The running deployment of a self-hosted bucket's Garage, with its node. */
export function liveGarage(db: DbOrTx, serviceId: string, environmentId: string) {
	return db
		.select({ id: deployment.id, nodeId: deployment.nodeId, info: node.info })
		.from(deployment)
		.innerJoin(node, eq(node.id, deployment.nodeId))
		.where(
			and(
				eq(deployment.serviceId, serviceId),
				eq(deployment.environmentId, environmentId),
				inArray(deployment.status, ['active', 'crashed'])
			)
		)
		.orderBy(desc(deployment.createdAt))
		.get();
}

/** A folder's prefix: empty for the top, else ending in `/`. */
const folder = (prefix: string) => (prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix);

function ready(ctx: Ctx, serviceId: string, environmentId: string) {
	const found = browse(ctx, serviceId, environmentId);
	if ('waiting' in found)
		throw new AppError('conflict', `${found.waiting}. Try again in a moment.`);
	return found;
}

/** One page of a folder, or why the bucket can't be browsed yet. */
export async function listObjects(
	ctx: Ctx,
	query: { serviceId: string; environmentId: string; prefix?: string; token?: string | null }
): Promise<BucketObjects> {
	const prefix = folder(query.prefix ?? '');
	const found = browse(ctx, query.serviceId, query.environmentId);
	if ('waiting' in found) {
		return { prefix, folders: [], objects: [], next: null, waiting: found.waiting };
	}
	const page = await listFolder(found.send, found.target, { prefix, token: query.token });
	return { prefix, ...page, waiting: null };
}

/**
 * An object to download: a short-lived link to it at the provider, or (from
 * a self-hosted bucket, through the agent) its bytes, up to 8 MiB.
 */
export async function downloadObject(
	ctx: Ctx,
	query: { serviceId: string; environmentId: string; key: string }
): Promise<{ url: string } | { body: Buffer; contentType: string; filename: string }> {
	const found = ready(ctx, query.serviceId, query.environmentId);
	const filename = query.key.split('/').at(-1) || 'object';
	if (!found.selfHosted) return { url: presignGet(found.target, query.key, filename) };
	const object = await getObject(found.send, found.target, query.key);
	return { ...object, filename };
}

export async function uploadObject(
	ctx: Ctx,
	input: {
		serviceId: string;
		environmentId: string;
		key: string;
		body: Buffer;
		contentType: string;
	}
) {
	if (input.body.length > BUCKET_OBJECT_MAX_BYTES) {
		throw new AppError(
			'validation_failed',
			`The object browser uploads objects of up to ${BUCKET_OBJECT_MAX_BYTES / 1024 / 1024} MiB; use an S3 client for bigger ones`
		);
	}
	const found = ready(ctx, input.serviceId, input.environmentId);
	await putObject(found.send, found.target, input.key, input.body, input.contentType);
}

export async function deleteObjects(
	ctx: Ctx,
	input: { serviceId: string; environmentId: string; keys: string[] }
) {
	const found = ready(ctx, input.serviceId, input.environmentId);
	await deleteS3Objects(found.send, found.target, input.keys);
}
