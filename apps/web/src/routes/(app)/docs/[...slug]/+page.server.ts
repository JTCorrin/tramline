import * as docs from '#lib/server/docs/index.js';
import { GUIDES } from '#lib/server/guides/guides.js';
import { DOCS_PAGES } from '#lib/docs/nav.js';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ params }) => {
	const at = DOCS_PAGES.findIndex((page) => page.slug === params.slug);
	if (at < 0) error(404, 'There’s no documentation page here');
	const guide = GUIDES.find((g) => g.docs === params.slug);
	return {
		guide: guide ? { id: guide.id, title: guide.title } : null,
		doc: docs.render(params.slug),
		previous: DOCS_PAGES[at - 1] ?? null,
		next: DOCS_PAGES[at + 1] ?? null
	};
};
