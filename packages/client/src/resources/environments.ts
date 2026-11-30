import type {
	Canvas,
	CreateEnvironment,
	Deployment,
	EnvironmentCosts,
	Environment,
	StagedChanges,
	UpdateEnvironment
} from '@tramline/contracts';
import { seg, type Http } from '../http';
import { defineResource } from '../resource';

const base = defineResource<
	Environment,
	CreateEnvironment,
	UpdateEnvironment,
	{ projectId: string }
>('/environments');

export const environments = (http: Http) => ({
	...base(http),
	/** Service nodes and reference edges for the project canvas. */
	canvas: (id: string) => http.get<Canvas>(`/environments/${seg(id)}/canvas`),
	/** What its running services cost a month. */
	costs: (id: string) => http.get<EnvironmentCosts>(`/environments/${seg(id)}/costs`),
	/** Staged, not yet deployed changes. */
	changes: (id: string) => http.get<StagedChanges>(`/environments/${seg(id)}/changes`),
	discard: (id: string) => http.delete<void>(`/environments/${seg(id)}/changes`),
	/** Applies staged changes and queues deployments. */
	deploy: (id: string) => http.post<Deployment[]>(`/environments/${seg(id)}/deploy`)
});
