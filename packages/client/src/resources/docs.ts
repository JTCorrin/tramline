import type { DocsHit, DocsPage, DocsPageSummary } from '@tramline/contracts';
import { seg, type Http } from '../http';

/** Tramline's documentation, as it was for the version that's running. */
export const docs = (http: Http) => ({
	list: () => http.get<DocsPageSummary[]>('/docs'),
	search: (query: string) => http.get<DocsHit[]>('/docs/search', { q: query }),
	/** A page's Markdown, by its slug (`backups`, `adapters/hetzner`). */
	get: (slug: string) => http.get<DocsPage>(`/docs/pages/${slug.split('/').map(seg).join('/')}`)
});
