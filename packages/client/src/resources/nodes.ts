import type {
	CreatedJoinToken,
	CreateJoinToken,
	DrainResult,
	NodeSummary,
	UpdateNode
} from '@tramline/contracts';
import { seg, type Http } from '../http';

export const nodes = (http: Http) => ({
	getAll: () => http.get<NodeSummary[]>('/nodes'),
	/** A one-time join token; the response holds the only copy. */
	join: (input: CreateJoinToken) => http.post<CreatedJoinToken>('/nodes', input),
	update: (id: string, input: UpdateNode) => http.patch<NodeSummary>(`/nodes/${seg(id)}`, input),
	drain: (id: string) => http.post<DrainResult>(`/nodes/${seg(id)}/drain`),
	/** Asks the node's agent to update itself to the latest image. */
	updateAgent: (id: string) => http.post<NodeSummary>(`/nodes/${seg(id)}/agent-update`),
	remove: (id: string) => http.delete<void>(`/nodes/${seg(id)}`)
});
