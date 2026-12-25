import path from 'node:path';
import { Marked, type Token, type Tokens } from 'marked';

export interface DocsHeading {
	id: string;
	text: string;
	depth: number;
}

const REPOSITORY = 'https://github.com/JTCorrin/tramline/blob/main';

const escape = (text: string) =>
	text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The words of some inline Markdown, without its formatting. */
function plain(tokens: Token[] = []): string {
	return tokens
		.map((token) => {
			if (token.type === 'html') return '';
			if (token.type === 'br') return ' ';
			const inner = (token as { tokens?: Token[] }).tokens;
			return inner ? plain(inner) : ((token as { text?: string }).text ?? '');
		})
		.join('');
}

/** A heading's id, as GitHub makes it, so links to one work in both places. */
export const slugify = (text: string) =>
	text
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, '')
		.replace(/ /g, '-');

/** Ids for a page's headings: a repeated one gets `-1`, `-2`…, as on GitHub. */
function headingIds() {
	const seen = new Map<string, number>();
	return (text: string) => {
		const id = slugify(text);
		const count = seen.get(id) ?? 0;
		seen.set(id, count + 1);
		return count ? `${id}-${count}` : id;
	};
}

export interface RenderOptions {
	/** The file, from the repository's root: links in it are relative to this. */
	path: string;
	/** Files that are pages here → their slug. */
	pages: Map<string, string>;
	/** Image files → where they're served. */
	images: Map<string, string>;
}

/** A link in a file: to a page here when there is one, or else to the file on GitHub. */
function resolveLink(href: string, options: RenderOptions) {
	if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return { href, external: true };
	if (href.startsWith('#')) return { href, external: false };
	const [file, hash] = href.split('#') as [string, string?];
	const target = path.posix.normalize(path.posix.join(path.posix.dirname(options.path), file));
	const slug = options.pages.get(target);
	const anchor = hash ? `#${hash}` : '';
	return slug
		? { href: `/docs/${slug}${anchor}`, external: false }
		: { href: `${REPOSITORY}/${target}${anchor}`, external: true };
}

/** A page as HTML. The Markdown is Tramline's own, from its repository. */
export function renderDocs(markdown: string, options: RenderOptions) {
	const headings: DocsHeading[] = [];
	const idFor = headingIds();
	const marked = new Marked({
		gfm: true,
		renderer: {
			heading({ tokens, depth }: Tokens.Heading) {
				const text = plain(tokens);
				const id = idFor(text);
				if (depth > 1 && depth < 4) headings.push({ id, text, depth });
				const inner = this.parser.parseInline(tokens);
				if (depth === 1) return `<h1 id="${escape(id)}">${inner}</h1>\n`;
				return `<h${depth} id="${escape(id)}"><a href="#${escape(id)}" class="docs-anchor">${inner}</a></h${depth}>\n`;
			},
			link({ href, tokens }: Tokens.Link) {
				const link = resolveLink(href, options);
				const rel = link.external ? ' target="_blank" rel="noreferrer"' : '';
				return `<a href="${escape(link.href)}"${rel}>${this.parser.parseInline(tokens)}</a>`;
			},
			image({ href, text }: Tokens.Image) {
				const file = path.posix.normalize(path.posix.join(path.posix.dirname(options.path), href));
				const src = options.images.get(file);
				return src
					? `<img src="${escape(src)}" alt="${escape(text)}" loading="lazy">`
					: escape(text);
			},
			code({ text, lang }: Tokens.Code) {
				const language = lang ? ` data-language="${escape(lang)}"` : '';
				return `<div class="docs-code"><pre${language}><code>${escape(text)}</code></pre></div>\n`;
			}
		},
		hooks: {
			// wide tables scroll by themselves instead of stretching the page
			postprocess: (html) =>
				html
					.replace(/<table>/g, '<div class="docs-table"><table>')
					.replace(/<\/table>/g, '</table></div>')
		}
	});
	return { html: marked.parse(markdown, { async: false }), headings };
}

/** A page split at its headings, as words to search. */
export function parseSections(markdown: string) {
	const idFor = headingIds();
	const sections: { heading: string | null; anchor: string | null; text: string }[] = [
		{ heading: null, anchor: null, text: '' }
	];
	const add = (text: string) => {
		const last = sections.at(-1)!;
		last.text = `${last.text} ${text}`.replace(/\s+/g, ' ').trim();
	};
	const walk = (token: Token) => {
		if (token.type === 'heading') {
			const text = plain(token.tokens);
			const id = idFor(text);
			if (token.depth > 1) sections.push({ heading: text, anchor: id, text: '' });
		} else if (token.type === 'table') {
			for (const row of [token.header, ...token.rows] as Tokens.TableCell[][])
				add(row.map((cell) => plain(cell.tokens)).join(' · '));
		} else if (token.type === 'list') {
			for (const item of (token as Tokens.List).items) item.tokens.forEach(walk);
		} else if (token.type === 'code') {
			add(token.text);
		} else if (token.type !== 'space' && token.type !== 'html') {
			add(plain([token]));
		}
	};
	new Marked({ gfm: true }).lexer(markdown).forEach(walk);
	return sections;
}
