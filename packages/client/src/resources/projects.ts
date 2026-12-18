import type {
	CreateProject,
	PreviewSettings,
	Project,
	ProjectCosts,
	UpdatePreviewSettings,
	UpdateProject
} from '@tramline/contracts';
import { seg, type Http } from '../http';
import { defineResource } from '../resource';

const base = defineResource<Project, CreateProject, UpdateProject>('/projects');

export const projects = (http: Http) => ({
	...base(http),
	/** What the project costs a month, environment by environment. */
	costs: (id: string) => http.get<ProjectCosts>(`/projects/${seg(id)}/costs`),
	/** Pull request previews: null while they're off. */
	previews: (id: string) => http.get<PreviewSettings>(`/projects/${seg(id)}/previews`),
	/** Turns previews on, or changes them; webhooks then deploy previews as you. */
	setPreviews: (id: string, input: UpdatePreviewSettings) =>
		http.put<NonNullable<PreviewSettings>>(`/projects/${seg(id)}/previews`, input),
	/** Turns previews off. Running previews stay until their pull requests close. */
	disablePreviews: (id: string) => http.delete<void>(`/projects/${seg(id)}/previews`)
});
