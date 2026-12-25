import { describe, expect, it } from 'vitest';
import { DOCS_PAGES, providerDocs } from '../../docs/nav';
import * as docs from './index';
import { parseSections, renderDocs, slugify } from './render';

const options = { path: 'docs/adapters/aws.md', pages: new Map(), images: new Map() };

describe('the documentation', () => {
	/** Written for contributors, and read on GitHub. */
	const NOT_IN_APP = ['docs/README.md', 'docs/roadmap.md', 'docs/releasing.md'];

	it('has every file under docs/ in its sidebar, once', () => {
		const shown = DOCS_PAGES.map((p) =>
			p.slug === 'security' ? 'SECURITY.md' : `docs/${p.slug}.md`
		);
		expect([...shown, ...NOT_IN_APP].sort()).toEqual(docs.docsFiles().sort());
	});

	it('links only to pages, headings and images that exist', () => {
		const pages = new Map(DOCS_PAGES.map((p) => [p.slug as string, docs.render(p.slug).html]));
		const broken: string[] = [];
		for (const [slug, html] of pages) {
			for (const [, href] of html.matchAll(/<a href="([^"]+)"/g)) {
				const [path, anchor] = href!.split('#') as [string, string?];
				if (/^https?:/.test(path)) {
					// a link to a file that isn't a page here goes to GitHub; it must be one we know
					const file = path.split('/tramline/blob/main/')[1];
					if (file?.endsWith('.md') && ![...NOT_IN_APP, 'CONTRIBUTING.md'].includes(file))
						broken.push(`${slug}: ${href}`);
					continue;
				}
				const target = path ? pages.get(path.replace('/docs/', '')) : html;
				if (!target || (anchor && !target.includes(` id="${anchor}"`)))
					broken.push(`${slug}: ${href}`);
			}
			for (const [, alt] of docs.get(slug).markdown.matchAll(/!\[([^\]]*)\]\(/g)) {
				if (!html.includes(`alt="${alt}"`)) broken.push(`${slug}: image ${alt}`);
			}
		}
		expect(broken).toEqual([]);
	});

	it('gives each page a title and headings', () => {
		const page = docs.render('backups');
		expect(page.html).toContain('<h1 id="backups">Backups</h1>');
		expect(page.headings).toContainEqual({ id: 'restore-one', text: 'Restore one', depth: 2 });
		expect(docs.render('backups')).toBe(page);
		expect(() => docs.get('nope')).toThrow('Documentation page not found');
		// in the repository, but not a page here
		expect(() => docs.get('roadmap')).toThrow('Documentation page not found');
	});

	it('knows which page is about a provider', () => {
		expect(providerDocs('hetzner')).toBe('adapters/hetzner');
		expect(providerDocs('manual')).toBeNull();
	});
});

describe('searching the documentation', () => {
	it('puts pages and headings about the words first', () => {
		expect(docs.search('backups')[0]).toMatchObject({ slug: 'backups', heading: null });
		expect(docs.search('pull request previews')[0]).toMatchObject({
			slug: 'environments',
			anchor: 'pull-request-previews'
		});
		expect(docs.search('hetzner')[0]!.slug).toBe('adapters/hetzner');
	});

	it('finds words in the text, and shows them', () => {
		const [hit] = docs.search('TRAMLINE_ANONYMIZE_IPS');
		expect(hit!.excerpt).toContain('TRAMLINE_ANONYMIZE_IPS');
	});

	it('needs every word, and finds nothing for none', () => {
		expect(docs.search('backups zzzzz')).toEqual([]);
		expect(docs.search('   ')).toEqual([]);
	});
});

describe('rendering Markdown', () => {
	it('sends links to files that are not pages to GitHub', () => {
		const { html } = renderDocs('[plan](../roadmap.md#later) [site](https://example.com)', options);
		expect(html).toContain(
			'href="https://github.com/JTCorrin/tramline/blob/main/docs/roadmap.md#later"'
		);
		expect(html).toContain('<a href="https://example.com" target="_blank" rel="noreferrer">');
	});

	it('escapes code, and shows the text of an image it has no file for', () => {
		const { html } = renderDocs(
			'```sh\necho "<b>" && ${{ KEY }}\n```\n\n![A chart](missing.png)',
			options
		);
		expect(html).toContain('echo &quot;&lt;b&gt;&quot; &amp;&amp; ${{ KEY }}');
		expect(html).toContain('data-language="sh"');
		expect(html).toContain('<p>A chart</p>');
	});

	it('makes the ids GitHub does', () => {
		expect(slugify("Backups of Tramline's own database")).toBe('backups-of-tramlines-own-database');
		const { headings } = renderDocs('# Page\n\n## `Set` it up\n\n## Set it up', options);
		expect(headings.map((h) => h.id)).toEqual(['set-it-up', 'set-it-up-1']);
	});

	it('splits a page into the parts search looks through', () => {
		const sections = parseSections(
			'# Page\n\nIntro **here**.\n\n## Table\n\n| A | B |\n| - | - |\n| 1 | `two` |\n\n- one\n  - nested\n'
		);
		expect(sections).toEqual([
			{ heading: null, anchor: null, text: 'Intro here.' },
			{ heading: 'Table', anchor: 'table', text: 'A · B 1 · two one nested' }
		]);
	});
});
