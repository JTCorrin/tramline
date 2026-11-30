import { endpoint } from '#lib/server/api/handler.js';
import { sseResponse } from '#lib/server/api/sse.js';
import { deployments } from '#lib/server/domain/index.js';
import { followLogs, readLogs } from '#lib/server/nodes/logs.js';
import { settings } from '#lib/server/settings.server.js';

/**
 * Server-sent events: the last 1000 log lines, then new lines as they arrive.
 * With `?format=json`, just the last `tail` lines (default 200), e.g. for agents.
 */
export const GET = endpoint((ctx, event) => {
	const id = event.params.id!;
	deployments.requireDeployment(ctx, id);
	if (event.url.searchParams.get('format') === 'json') {
		const tail = Math.min(1000, Math.max(1, Number(event.url.searchParams.get('tail')) || 200));
		return readLogs(settings.dataDir, id).slice(-tail);
	}
	return sseResponse(event.request.signal, ctx.userId, (sse) => {
		for (const line of readLogs(settings.dataDir, id)) sse.data(line);
		sse.event('ready', {});
		return followLogs(id, (line) => sse.data(line));
	});
});
