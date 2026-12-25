<script lang="ts">
	import { resolve } from '$app/paths';
	import type { DocsSlug } from '#lib/docs/nav.js';
	import { cn } from '#lib/utils.js';
	import BookOpenIcon from '@lucide/svelte/icons/book-open';
	import type { Snippet } from 'svelte';

	/** A link to a page of the docs, in a new tab so whatever's open here stays. */
	let {
		page,
		anchor,
		class: className,
		children
	}: { page: DocsSlug; anchor?: string; class?: string; children: Snippet } = $props();
</script>

<a
	href="{resolve('/(app)/docs/[...slug]', { slug: page })}{anchor ? `#${anchor}` : ''}"
	target="_blank"
	class={cn(
		'inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline',
		className
	)}
>
	<BookOpenIcon class="size-3.5" />
	{@render children()}
</a>
