<script lang="ts">
	import { afterNavigate } from '$app/navigation';
	import DocsSidebar from '#lib/components/docs/docs-sidebar.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Sheet from '#lib/components/ui/sheet/index.js';
	import MenuIcon from '@lucide/svelte/icons/menu';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();

	let open = $state(false);
	let sidebar = $state<HTMLElement>();

	afterNavigate(() => {
		open = false;
		// keep the page's own entry in sight, without moving the page
		const current = sidebar?.querySelector<HTMLElement>('[aria-current="page"]');
		if (!sidebar || !current) return;
		const { top, bottom } = current.getBoundingClientRect();
		const view = sidebar.getBoundingClientRect();
		if (top < view.top || bottom > Math.min(view.bottom, window.innerHeight))
			sidebar.scrollTop += top - view.top - view.height / 2;
	});
</script>

<div class="flex flex-1">
	<!-- the bottom padding is the header's height, which pushes the end of the list off screen -->
	<aside
		bind:this={sidebar}
		class="sticky top-0 hidden h-svh w-64 shrink-0 overflow-y-auto border-r bg-sidebar pb-14 lg:block"
		data-testid="docs-sidebar"
	>
		<DocsSidebar />
	</aside>
	<div class="min-w-0 flex-1">
		<div class="border-b px-4 py-2 lg:hidden">
			<Button variant="ghost" size="sm" onclick={() => (open = true)}>
				<MenuIcon /> All pages
			</Button>
		</div>
		{@render children()}
	</div>
</div>

<Sheet.Root bind:open>
	<Sheet.Content side="left" class="w-72 gap-0 p-0">
		<Sheet.Header class="sr-only">
			<Sheet.Title>Documentation</Sheet.Title>
			<Sheet.Description>Every page of the documentation</Sheet.Description>
		</Sheet.Header>
		<div class="overflow-y-auto pt-8"><DocsSidebar /></div>
	</Sheet.Content>
</Sheet.Root>
