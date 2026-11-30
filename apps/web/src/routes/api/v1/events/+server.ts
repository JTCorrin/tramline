import { endpoint, param } from '#lib/server/api/handler.js';
import { sseResponse } from '#lib/server/api/sse.js';
import { requireProject } from '#lib/server/domain/access.js';
import { subscribe } from '#lib/server/events.js';

/** Server-sent events telling clients which parts of a project changed. */
export const GET = endpoint((ctx, event) => {
	const projectId = param(event, 'projectId');
	requireProject(ctx, projectId);
	return sseResponse(event.request.signal, ctx.userId, (sse) => {
		sse.send(': connected\n\n');
		return subscribe(projectId, (data) => sse.data(data));
	});
});
