import type {
	CreateJoinToken,
	CreatedJoinToken,
	DrainResult,
	NodeSizes,
	NodeSummary,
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
	drain: (id: string) => http.post<DrainResult>(`/nodes/${seg(id)}/drain`),
	/** Asks the node's agent to update itself to the latest image. */
	updateAgent: (id: string) => http.post<NodeSummary>(`/nodes/${seg(id)}/agent-update`),
	/** Grows the disk of a machine Tramline created; it restarts to use the room. */
	resizeDisk: (id: string, input: ResizeNodeDisk) =>
		http.post<NodeSummary>(`/nodes/${seg(id)}/disk`, input),
	/** Restarts the machine behind a node, through its provider; it shows as restarting until it's back. */
	restart: (id: string) => http.post<NodeSummary>(`/nodes/${seg(id)}/restart`),
	/** The sizes the node's machine could move to, each with why not when it can't. */
	sizes: (id: string) => http.get<NodeSizes>(`/nodes/${seg(id)}/sizes`),
	resize: (id: string, input: ResizeNode) =>
		http.post<NodeSummary>(`/nodes/${seg(id)}/resize`, input),
	remove: (id: string) => http.delete<void>(`/nodes/${seg(id)}`)
});
