import type {
	CreateJoinToken,
	CreatedJoinToken,
	DrainNode,
	DrainResult,
	Move,
	MovePlan,
	MoveServices,
	NodeSizes,
	NodeSummary,
	ReplacedNodeToken,
	ResizeNode,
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
	/**
	 * Believes what the node's agent reported that was held back (`unconfirmed`):
	 * a larger size, or a new WireGuard key.
	 */
	confirm: (id: string) => http.post<NodeSummary>(`/nodes/${seg(id)}/confirm`),
	/**
	 * Replaces the node's token: the old one stops working now. `join.command`
	 * enrolls the machine again as the same node (the only copy). Session only.
	 */
	replaceToken: (id: string) => http.post<ReplacedNodeToken>(`/nodes/${seg(id)}/token`),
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
	/** Restarts the machine behind a node, through its provider; it shows as restarting until it's back. */
	restart: (id: string) => http.post<NodeSummary>(`/nodes/${seg(id)}/restart`),
	/** The sizes the node's machine could move to, each with why not when it can't. */
	sizes: (id: string) => http.get<NodeSizes>(`/nodes/${seg(id)}/sizes`),
	resize: (id: string, input: ResizeNode) =>
		http.post<NodeSummary>(`/nodes/${seg(id)}/resize`, input),
	remove: (id: string) => http.delete<void>(`/nodes/${seg(id)}`)
});
