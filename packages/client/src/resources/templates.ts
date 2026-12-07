import type {
	ExportTemplate,
	ExportedTemplate,
	InstallTemplate,
	InstalledTemplate,
	Template,
	TemplateInput,
	TemplateSummary
} from '@tramline/contracts';
import { seg, type Http } from '../http';

export const templates = (http: Http) => ({
	/** The template gallery: Tramline's own, then the organization's. */
	list: () => http.get<TemplateSummary[]>('/templates'),
	get: (id: string) => http.get<TemplateSummary>(`/templates/${seg(id)}`),
	/** One of the organization's own templates, whole: its `tramline.json`. */
	source: (id: string) => http.get<Template>(`/templates/${seg(id)}/source`),
	/** Saves a `tramline.json` among the organization's templates. */
	save: (template: TemplateInput) => http.post<TemplateSummary>('/templates', template),
	/** Deletes one of the organization's own templates. */
	remove: (id: string) => http.delete<void>(`/templates/${seg(id)}`),
	/** An environment as a template; with `save`, kept among the organization's. */
	export: (environmentId: string, input: ExportTemplate) =>
		http.post<ExportedTemplate>(`/environments/${seg(environmentId)}/template`, input),
	/** Adds a template's services to a project, staged in every environment. */
	install: (projectId: string, input: InstallTemplate) =>
		http.post<InstalledTemplate>(`/projects/${seg(projectId)}/templates`, input)
});
