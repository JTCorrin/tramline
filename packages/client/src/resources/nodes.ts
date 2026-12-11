import type {
	CreateJoinToken,
	CreatedJoinToken,
	DrainNode,
	DrainResult,
	Move,
	MovePlan,
	MoveServices,
	NodeSummary,
	ResizeNodeDisk,
	UpdateNode
} from '@tramline/contracts';
import { seg, type Http } from '../http';

export const nodes = (http: Http) => ({
	getAll: () => http.get<NodeSummary[]>('/nodes'),
	/** A one-time join token; the response holds the only copy. */
	join: (input: CreateJoinToken) => http.post<CreatedJoinToken>('/nodes', input),
	update: (id: string, input: UpdateNode) => http.patch<NodeSummary>(`/nodes/${seg(id)}`, input),
	/** Cordons the node and moves its stateless work; with `moveTo`, what's left (data, pins) moves there. */
	drain: (id: string, input?: DrainNode) =>
		http.post<DrainResult>(`/nodes/${seg(id)}/drain`, input),
	/** Asks the node's agent to update itself to the latest image. */
	updateAgent: (id: string) => http.post<NodeSummary>(`/nodes/${seg(id)}/agent-update`),
	/** Grows the disk of a machine Tramline created; it restarts to use the room. */
	resizeDisk: (id: string, input: ResizeNodeDisk) =>
		http.post<NodeSummary>(`/nodes/${seg(id)}/disk`, input),
	/**
	 * Moves services from this node to another (`dryRun`: only says what would
	 * happen). Those with data are down while it's copied over the mesh.
	 */
	move: (id: string, input: MoveServices) => http.post<MovePlan>(`/nodes/${seg(id)}/move`, input),
	/** Services moving to or from this node, and those that moved lately. */
	moves: (id: string) => http.get<Move[]>(`/nodes/${seg(id)}/moves`),
	remove: (id: string) => http.delete<void>(`/nodes/${seg(id)}`)
});
