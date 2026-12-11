import { AgentHello } from '@tramline/contracts';
import { agentEndpoint } from '#lib/server/api/agent.js';
import { body, secrets } from '#lib/server/api/handler.js';
import { db } from '#lib/server/db/index.js';
import { refreshPublicAddress } from '#lib/server/domain/adapters.js';
import { recordHello } from '#lib/server/nodes/registry.js';
import { settings } from '#lib/server/settings.server.js';

export const POST = agentEndpoint(async (node, event) => {
	recordHello(db, node.id, await body(event, AgentHello));
	// the agent says hello as it starts, so after any restart: a machine stopped and
	// started may have a new public address, which the mesh endpoint follows
	void refreshPublicAddress(
		{ db, secrets, settings, userId: 'system', organizationId: '' },
		node.id
	).catch((error) =>
		console.error(`[nodes] couldn't look up ${node.name}'s public address:`, error)
	);
	return { nodeId: node.id, name: node.name };
});
