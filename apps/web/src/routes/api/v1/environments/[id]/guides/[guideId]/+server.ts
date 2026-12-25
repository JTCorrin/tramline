import { UpdateGuide } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { guides } from '#lib/server/domain/index.js';

export const PATCH = endpoint(async (ctx, event) =>
	guides.update(ctx, event.params.id!, event.params.guideId!, await body(event, UpdateGuide))
);

// taking a guide off the canvas stops nothing, so it doesn't need the `deploy` scope
export const DELETE = endpoint(
	(ctx, { params }) => guides.remove(ctx, params.id!, params.guideId!),
	{ scope: 'write' }
);
