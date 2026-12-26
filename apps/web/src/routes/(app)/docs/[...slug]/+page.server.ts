import * as docs from '#lib/server/docs/index.js';
import { db } from '#lib/server/db/index.js';
import { admins } from '#lib/server/domain/index.js';
import { secrets } from '#lib/server/api/handler.js';
import { GUIDES } from '#lib/server/guides/guides.js';
import { NODES_GUIDES } from '#lib/server/guides/nodes-guides.js';
import { settings } from '#lib/server/settings.server.js';
import { DOCS_PAGES } from '#lib/docs/nav.js';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/** The step-by-step guide about the same thing, for whoever can follow it. */
function guideFor(slug: string, userId: string) {
	const about = ({ docs }: { docs: string }) => docs === slug;
	const project = GUIDES.find(about);
	if (project) return { id: project.id, title: project.title, canvas: 'project' as const };
	const nodes = NODES_GUIDES.find(about);
	if (!nodes) return null;
	const ctx = { db, secrets, settings, userId, organizationId: '' };
	if (!admins.isInstallAdmin(ctx)) return null;
	return { id: nodes.id, title: nodes.title, canvas: 'nodes' as const };
}

export const load: PageServerLoad = async ({ params, parent }) => {
	const at = DOCS_PAGES.findIndex((page) => page.slug === params.slug);
	if (at < 0) error(404, 'There’s no documentation page here');
	const { user } = await parent();
	return {
		guide: guideFor(params.slug, user.id),
		doc: docs.render(params.slug),
		previous: DOCS_PAGES[at - 1] ?? null,
		next: DOCS_PAGES[at + 1] ?? null
	};
};
