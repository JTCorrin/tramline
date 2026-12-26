import { AgentReport } from '@tramline/contracts';
import { agentEndpoint } from '#lib/server/api/agent.js';
import { body, secrets } from '#lib/server/api/handler.js';
import { db } from '#lib/server/db/index.js';
import { reconcile } from '#lib/server/nodes/reconciler.js';
import { recordReport } from '#lib/server/nodes/registry.js';
import { noticeSpot } from '#lib/server/nodes/spot-notice.js';
import { settings } from '#lib/server/settings.server.js';

export const POST = agentEndpoint(async (node, event) => {
	const report = await body(event, AgentReport);
	const changed = recordReport(db, node.id, report);
	// a spot machine about to go: its work moves now, while it still runs
	if (report.spotNotice) {
		noticeSpot(
			{ db, secrets, settings, userId: 'system', organizationId: '' },
			node.id,
			report.spotNotice
		);
	}
	// one that only repeats the last leaves it to the reconciler's own timer
	if (changed || report.spotNotice) reconcile(db, settings);
});
