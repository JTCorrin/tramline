import { BUCKET_OBJECT_MAX_BYTES, DeleteBucketObjects } from '@tramline/contracts';
import { AppError } from '#lib/server/api/errors.js';
import { body, endpoint, param } from '#lib/server/api/handler.js';
import { deleteObjects, listObjects, uploadObject } from '#lib/server/domain/buckets/objects.js';

/** One page of a folder in the bucket: `prefix` (a folder, ending in `/`) and `token` for the next page. */
export const GET = endpoint((ctx, event) =>
	listObjects(ctx, {
		serviceId: event.params.id!,
		environmentId: param(event, 'environmentId'),
		prefix: event.url.searchParams.get('prefix') ?? '',
		token: event.url.searchParams.get('token')
	})
);

/**
 * Puts an object at `key`: the request body, up to 8 MiB, with its Content-Type. It's written
 * at once and may replace what's there, not staged, so tokens need the deploy scope.
 */
export const PUT = endpoint(
	async (ctx, event) => {
		const declared = Number(event.request.headers.get('content-length') ?? 0);
		if (declared > BUCKET_OBJECT_MAX_BYTES) {
			throw new AppError(
				'validation_failed',
				`The object browser uploads objects of up to ${BUCKET_OBJECT_MAX_BYTES / 1024 / 1024} MiB; use an S3 client for bigger ones`
			);
		}
		await uploadObject(ctx, {
			serviceId: event.params.id!,
			environmentId: param(event, 'environmentId'),
			key: param(event, 'key'),
			body: Buffer.from(await event.request.arrayBuffer()),
			contentType: event.request.headers.get('content-type') || 'application/octet-stream'
		});
	},
	{ scope: 'deploy' }
);

/** Deletes objects, up to 100 at a time. */
export const DELETE = endpoint(async (ctx, event) => {
	const input = await body(event, DeleteBucketObjects);
	await deleteObjects(ctx, { serviceId: event.params.id!, ...input });
});
