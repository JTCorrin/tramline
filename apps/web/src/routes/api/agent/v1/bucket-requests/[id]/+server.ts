import { BucketRelayResult } from '@tramline/contracts';
import { agentEndpoint } from '#lib/server/api/agent.js';
import { body } from '#lib/server/api/handler.js';
import { answerBucketRequest } from '#lib/server/nodes/bucket-relay.js';

/** A node's response to an object browser request it sent to a Garage it runs. */
export const POST = agentEndpoint(async (node, event) => {
	answerBucketRequest(node.id, event.params.id!, await body(event, BucketRelayResult));
});
