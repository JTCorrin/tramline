import { AddGuide } from '@tramline/contracts';
import { body, endpoint } from '#lib/server/api/handler.js';
import { guides } from '#lib/server/domain/index.js';

/** Puts a step-by-step guide on the canvas. */
export const POST = endpoint(async (ctx, event) =>
	guides.add(ctx, event.params.id!, await body(event, AddGuide))
);
