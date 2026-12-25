<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { api } from '#lib/api.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { DOCS_NAV } from '#lib/docs/nav.js';
	import { cn } from '#lib/utils.js';
	import type { DocsHit } from '@tramline/contracts';

	let query = $state('');
	let hits = $state<DocsHit[] | null>(null);
	let failed = $state(false);

	$effect(() => {
		const q = query.trim();
		if (!q) {
			hits = null;
			failed = false;
			return;
		}
		let stale = false;
		const timer = setTimeout(async () => {
			try {
				const found = await api().docs.search(q);
				if (stale) return;
				hits = found;
				failed = false;
			} catch {
				if (!stale) failed = true;
			}
		}, 150);
		return () => {
			stale = true;
			clearTimeout(timer);
		};
	});

	const link = (slug: string) => resolve('/(app)/docs/[...slug]', { slug });
</script>

<div class="space-y-5 p-4">
	<Input
		type="search"
		placeholder="Search the docs"
		aria-label="Search the docs"
		bind:value={query}
	/>

	{#if query.trim() && failed}
		<p class="px-2 text-sm text-muted-foreground">Couldn't search. Try again.</p>
	{:else if query.trim() && hits}
		<ul class="space-y-1" data-testid="docs-results">
			{#each hits as hit (`${hit.slug}#${hit.anchor}`)}
				<li>
					<a
						class="block rounded-md px-2 py-1.5 hover:bg-sidebar-accent"
						href="{link(hit.slug)}{hit.anchor ? `#${hit.anchor}` : ''}"
					>
						<div class="text-sm font-medium">{hit.heading ?? hit.title}</div>
						{#if hit.heading}<div class="text-xs text-muted-foreground">{hit.title}</div>{/if}
						<div class="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{hit.excerpt}</div>
					</a>
				</li>
			{:else}
				<li class="px-2 text-sm text-muted-foreground">Nothing found for “{query.trim()}”.</li>
			{/each}
		</ul>
	{:else}
		<nav class="space-y-5" aria-label="Documentation">
			{#each DOCS_NAV as section (section.title)}
				<div>
					<div class="px-2 text-xs font-medium text-muted-foreground">{section.title}</div>
					<ul class="mt-1">
						{#each section.pages as item (item.slug)}
							{@const active = page.params.slug === item.slug}
							<li>
								<a
									href={link(item.slug)}
									aria-current={active ? 'page' : undefined}
									class={cn(
										'block rounded-md px-2 py-1 text-sm text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-foreground',
										active && 'bg-sidebar-accent font-medium text-sidebar-foreground'
									)}>{item.title}</a
								>
							</li>
						{/each}
					</ul>
				</div>
			{/each}
		</nav>
	{/if}
</div>
