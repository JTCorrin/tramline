import { endpoint, param } from '#lib/server/api/handler.js';
import { downloadObject } from '#lib/server/domain/buckets/objects.js';

/**
 * Downloads an object: a redirect to a five-minute link at the provider, or,
 * for a self-hosted bucket, its bytes (up to 8 MiB) through its node's agent.
 */
export const GET = endpoint(async (ctx, event) => {
	const found = await downloadObject(ctx, {
		serviceId: event.params.id!,
		environmentId: param(event, 'environmentId'),
		key: param(event, 'key')
	});
	if ('url' in found) {
		return new Response(null, {
			status: 302,
			headers: { location: found.url, 'cache-control': 'no-store' }
		});
	}
	return new Response(new Uint8Array(found.body), {
		headers: {
			// never rendered here: a bucket's HTML or SVG mustn't run on Tramline's origin
			'content-type': 'application/octet-stream',
			'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(found.filename)}`,
			'x-content-type-options': 'nosniff',
			'cache-control': 'no-store'
		}
	});
});
