import { z } from 'zod';

/** A page of Tramline's documentation: a file under `docs/`, by its path without `.md`. */
export const DocsPageSummary = z.object({
	/** e.g. `backups` or `adapters/hetzner` */
	slug: z.string(),
	title: z.string(),
	/** The part of the sidebar it's in, e.g. "Machines". */
	section: z.string()
});
export type DocsPageSummary = z.infer<typeof DocsPageSummary>;

export const DocsPage = DocsPageSummary.extend({ markdown: z.string() });
export type DocsPage = z.infer<typeof DocsPage>;

/** Where a search matched: a page, or one heading's part of it. */
export const DocsHit = DocsPageSummary.extend({
	/** The heading it's under; null for the top of the page. */
	heading: z.string().nullable(),
	/** That heading's id on the page. */
	anchor: z.string().nullable(),
	excerpt: z.string()
});
export type DocsHit = z.infer<typeof DocsHit>;
