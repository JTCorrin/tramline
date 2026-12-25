import type { AddGuide, CanvasGuide, GuideSummary, UpdateGuide } from '@tramline/contracts';
import { seg, type Http } from '../http';

/** Step-by-step guides, and those on an environment's canvas. */
export const guides = (http: Http) => ({
	/** Every guide; with an environment, which ones fit it now. */
	list: (environmentId?: string) => http.get<GuideSummary[]>('/guides', { environmentId }),
	/** Puts a guide on the canvas, or returns the one already there. */
	add: (environmentId: string, input: AddGuide) =>
		http.post<CanvasGuide>(`/environments/${seg(environmentId)}/guides`, input),
	update: (environmentId: string, id: string, patch: UpdateGuide) =>
		http.patch<CanvasGuide>(`/environments/${seg(environmentId)}/guides/${seg(id)}`, patch),
	remove: (environmentId: string, id: string) =>
		http.delete<void>(`/environments/${seg(environmentId)}/guides/${seg(id)}`)
});
