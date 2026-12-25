<script lang="ts">
	import { resolve } from '$app/paths';
	import DocsGuide from '#lib/components/guides/docs-guide.svelte';
	import { copyText } from '#lib/clipboard.js';
	import type { Attachment } from 'svelte/attachments';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	/** Adds a copy button to each block of code. */
	const copyButtons: Attachment<HTMLElement> = (article) => {
		const added: HTMLElement[] = [];
		for (const block of article.querySelectorAll<HTMLElement>('.docs-code')) {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'docs-copy';
			button.textContent = 'Copy';
			button.addEventListener('click', () => copyText(block.querySelector('code')!.innerText));
			block.append(button);
			added.push(button);
		}
		return () => added.forEach((button) => button.remove());
	};
</script>

<svelte:head><title>{data.doc.title} · Tramline docs</title></svelte:head>

<div class="mx-auto flex w-full max-w-6xl gap-10 px-6 py-10">
	<main class="min-w-0 flex-1">
		{#if data.guide}
			{#key data.guide.id}<DocsGuide guide={data.guide} />{/key}
		{/if}
		{#key data.doc.slug}
			<article
				class="docs prose max-w-3xl prose-zinc dark:prose-invert"
				data-testid="docs-page"
				{@attach copyButtons}
			>
				<!-- eslint-disable-next-line svelte/no-at-html-tags -- Tramline's own Markdown, built in from docs/ -->
				{@html data.doc.html}
			</article>
		{/key}
		<nav
			class="mt-12 flex max-w-3xl justify-between gap-4 border-t pt-6 text-sm"
			aria-label="Pages"
		>
			{#if data.previous}
				<a href={resolve('/(app)/docs/[...slug]', { slug: data.previous.slug })}>
					<span class="block text-xs text-muted-foreground">Previous</span>
					{data.previous.title}
				</a>
			{/if}
			{#if data.next}
				<a
					class="ml-auto text-right"
					href={resolve('/(app)/docs/[...slug]', { slug: data.next.slug })}
				>
					<span class="block text-xs text-muted-foreground">Next</span>
					{data.next.title}
				</a>
			{/if}
		</nav>
	</main>
	{#if data.doc.headings.length > 1}
		<aside class="hidden w-52 shrink-0 xl:block">
			<nav
				class="sticky top-10 max-h-[calc(100svh-5rem)] overflow-y-auto"
				aria-label="On this page"
			>
				<div class="text-xs font-medium">On this page</div>
				<ul class="mt-2 space-y-1.5 text-sm">
					{#each data.doc.headings as heading (heading.id)}
						<li class={heading.depth === 3 ? 'pl-3' : ''}>
							<a class="text-muted-foreground hover:text-foreground" href="#{heading.id}"
								>{heading.text}</a
							>
						</li>
					{/each}
				</ul>
			</nav>
		</aside>
	{/if}
</div>

<style>
	.docs :global(.docs-anchor) {
		color: inherit;
		font-weight: inherit;
		text-decoration: none;
	}
	.docs :global(.docs-anchor:hover) {
		text-decoration: underline;
	}
	.docs :global(:is(h2, h3, h4)) {
		scroll-margin-top: 1.5rem;
	}
	.docs :global(.docs-code) {
		position: relative;
	}
	.docs :global(.docs-code pre) {
		border: 1px solid var(--color-border);
		background: var(--color-muted);
		color: var(--color-foreground);
	}
	.docs :global(.docs-copy) {
		position: absolute;
		top: 0.5rem;
		right: 0.5rem;
		padding: 0.125rem 0.5rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		background: var(--color-background);
		color: var(--color-muted-foreground);
		font-size: 0.75rem;
		cursor: pointer;
	}
	.docs :global(.docs-copy:hover) {
		color: var(--color-foreground);
	}
	.docs :global(.docs-table) {
		overflow-x: auto;
	}
	.docs :global(.docs-table td:first-child code) {
		white-space: nowrap;
	}
	.docs :global(:not(pre) > code) {
		padding: 0.125rem 0.3rem;
		border-radius: var(--radius-sm);
		background: var(--color-muted);
		font-weight: 500;
		overflow-wrap: anywhere;
	}
	.docs :global(:not(pre) > code::before),
	.docs :global(:not(pre) > code::after) {
		content: none;
	}
	.docs :global(img) {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
	}
</style>
