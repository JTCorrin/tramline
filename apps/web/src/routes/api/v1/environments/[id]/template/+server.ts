import { ExportTemplate } from '@tramline/contracts';
import { AppError } from '#lib/server/api/errors.js';
import { body, endpoint } from '#lib/server/api/handler.js';
import { allows } from '#lib/server/domain/tokens.js';
import * as templates from '#lib/server/templates/index.js';

/**
 * The environment as a template. Without `save` it changes nothing (a read
 * token can ask, to look it over); with it, it's saved among the
 * organization's templates, which a token needs `write` for.
 */
export const POST = endpoint(
	async (ctx, event) => {
		const input = await body(event, ExportTemplate);
		if (input.save && ctx.token && !allows(ctx.token.scopes, 'write')) {
			throw new AppError('forbidden', 'This token needs the write scope');
		}
		return templates.exportEnvironment(ctx, event.params.id!, input);
	},
	{ scope: 'read' }
);
