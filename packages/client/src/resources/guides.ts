import type {
	AddGuide,
	AddNodesGuide,
	CanvasGuide,
	GuideSummary,
	NodesGuide,
	UpdateGuide,
	UpdateNodesGuide
} from '@tramline/contracts';
import { seg, type Http } from '../http';

/** Step-by-step guides, and those on an environment's canvas. */
export const guides = (http: Http) => ({
	/**
	 * The guides for projects, and for an install admin those for the Nodes
	 * canvas too; with an environment, which ones fit it now.
	 */
	list: (environmentId?: string) => http.get<GuideSummary[]>('/guides', { environmentId }),
	/** Puts a guide on the canvas, or returns the one already there. */
	add: (environmentId: string, input: AddGuide) =>
		http.post<CanvasGuide>(`/environments/${seg(environmentId)}/guides`, input),
	update: (environmentId: string, id: string, patch: UpdateGuide) =>
		http.patch<CanvasGuide>(`/environments/${seg(environmentId)}/guides/${seg(id)}`, patch),
	remove: (environmentId: string, id: string) =>
		http.delete<void>(`/environments/${seg(environmentId)}/guides/${seg(id)}`)
});

/** Guides on the Nodes canvas, shared by the install's admins. */
export const nodesGuides = (http: Http) => ({
	/** Those that can go there, and which ones fit it now. */
	list: () => http.get<GuideSummary[]>('/guides', { canvas: 'nodes' }),
	/** Those that are there. */
	getAll: () => http.get<NodesGuide[]>('/nodes/guides'),
	/** Puts a guide there, or returns the one already there. */
	add: (input: AddNodesGuide) => http.post<NodesGuide>('/nodes/guides', input),
	update: (id: string, patch: UpdateNodesGuide) =>
		http.patch<NodesGuide>(`/nodes/guides/${seg(id)}`, patch),
	remove: (id: string) => http.delete<void>(`/nodes/guides/${seg(id)}`)
});
