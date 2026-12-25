import type { DocsHit, DocsPage, DocsPageSummary } from '@tramline/contracts';
import { DOCS_PAGES } from '../../docs/nav';
import { notFound } from '../api/errors';
import { parseSections, renderDocs, type DocsHeading } from './render';

/**
 * Tramline's documentation: the repository's `docs/`, built into the server so
 * it matches the version that's running and needs no internet.
 */
const FILES = import.meta.glob<string>(
	['../../../../../../docs/**/*.md', '../../../../../../SECURITY.md'],
	{
		query: '?raw',
		import: 'default',
		eager: true
	}
);
const IMAGES = import.meta.glob<string>('../../../../../../docs/images/*.{png,svg}', {
	query: '?url',
	import: 'default',
	eager: true
});

/** Repository path → what the bundler made of it. */
const byPath = (files: Record<string, string>) =>
	new Map(Object.entries(files).map(([key, value]) => [key.replace(/^(\.\.\/)+/, ''), value]));

const files = byPath(FILES);
const images = byPath(IMAGES);

export const docsFiles = () => [...files.keys()];

const pathOf = (slug: string) => (slug === 'security' ? 'SECURITY.md' : `docs/${slug}.md`);

export const list = (): DocsPageSummary[] => DOCS_PAGES.map((page) => ({ ...page }));

export function get(slug: string): DocsPage {
	const page = DOCS_PAGES.find((p) => p.slug === slug);
	const markdown = files.get(pathOf(slug));
	if (!page || markdown === undefined) throw notFound('Documentation page');
	return { ...page, markdown };
}

export interface RenderedDocs extends DocsPageSummary {
	html: string;
	headings: DocsHeading[];
}

const rendered = new Map<string, RenderedDocs>();

export function render(slug: string): RenderedDocs {
	const cached = rendered.get(slug);
	if (cached) return cached;
	const { markdown, ...page } = get(slug);
	const result = {
		...page,
		...renderDocs(markdown, {
			path: pathOf(slug),
			pages: new Map(DOCS_PAGES.map((p) => [pathOf(p.slug), p.slug])),
			images
		})
	};
	rendered.set(slug, result);
	return result;
}

const MAX_HITS = 12;
const EXCERPT = 160;

let index: (DocsPageSummary & {
	heading: string | null;
	anchor: string | null;
	text: string;
	lower: string;
})[];

function buildIndex() {
	return DOCS_PAGES.flatMap((page) =>
		parseSections(get(page.slug).markdown).map((section) => ({
			...page,
			...section,
			lower: section.text.toLowerCase()
		}))
	);
}

/** Sections holding every word of `query`, those with it in a title or heading first. */
export function search(query: string): DocsHit[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
	if (!words.length) return [];
	index ??= buildIndex();
	return index
		.map((section) => {
			const title = section.title.toLowerCase();
			const heading = section.heading?.toLowerCase() ?? '';
			let score = 0;
			for (const word of words) {
				const found =
					(title.includes(word) ? (section.heading ? 4 : 12) : 0) +
					(heading.includes(word) ? 8 : 0) +
					(section.lower.includes(word) ? 1 : 0);
				if (!found) return { section, score: 0 };
				score += found;
			}
			return { section, score };
		})
		.filter((hit) => hit.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, MAX_HITS)
		.map(({ section }) => ({
			slug: section.slug,
			title: section.title,
			section: section.section,
			heading: section.heading,
			anchor: section.anchor,
			excerpt: excerpt(section.text, section.lower, words)
		}));
}

function excerpt(text: string, lower: string, words: string[]) {
	const at = Math.min(
		...words.map((word) => lower.indexOf(word)).filter((i) => i >= 0),
		text.length
	);
	const start = at < EXCERPT / 2 || at === text.length ? 0 : text.lastIndexOf(' ', at - 40) + 1;
	const cut = text.slice(start, start + EXCERPT);
	return `${start ? '…' : ''}${cut.trim()}${start + EXCERPT < text.length ? '…' : ''}`;
}
