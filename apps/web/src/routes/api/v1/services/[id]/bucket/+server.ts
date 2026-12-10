import { endpoint, param } from '#lib/server/api/handler.js';
import { requireInstance } from '#lib/server/domain/access.js';
import { bucketInfo } from '#lib/server/domain/buckets/lifecycle.js';

/** The bucket service's bucket in an environment: where it is, its keys and what it holds. */
export const GET = endpoint((ctx, event) => {
	const { service, environment } = requireInstance(
		ctx,
		event.params.id!,
		param(event, 'environmentId')
	);
	return bucketInfo(ctx, service, environment);
});
