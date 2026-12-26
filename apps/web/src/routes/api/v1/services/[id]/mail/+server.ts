import { ChangeMail } from '@tramline/contracts';
import { body, endpoint, param } from '#lib/server/api/handler.js';
import { mail } from '#lib/server/domain/index.js';

export const GET = endpoint((ctx, event) =>
	mail.get(ctx, event.params.id!, param(event, 'environmentId'))
);

/** Stages one change to its mailboxes or aliases; deploy applies it. */
export const PATCH = endpoint(async (ctx, event) =>
	mail.change(ctx, event.params.id!, param(event, 'environmentId'), await body(event, ChangeMail))
);
