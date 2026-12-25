<script lang="ts">
	import { resolve } from '$app/paths';
	import { DOCS_NAV, type DocsSlug } from '#lib/docs/nav.js';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';

	const START: { slug: DocsSlug; title: string; about: string }[] = [
		{
			slug: 'first-deploy',
			title: 'Your first deploy',
			about: 'Run an app and a database, connect them, and see how changes work. About ten minutes.'
		},
		{
			slug: 'deploys',
			title: 'Deploy your code',
			about: 'From a GitHub repository, with a new deploy on every push.'
		},
		{
			slug: 'networking',
			title: 'Use your own domain',
			about: 'Put a service on the internet with HTTPS, even from home.'
		},
		{
			slug: 'backups',
			title: 'Set up backups',
			about: 'Choose where they go, set a schedule, and check they can be restored.'
		},
		{
			slug: 'nodes',
			title: 'Add a machine',
			about: 'Your own hardware, Proxmox, or nine cloud providers.'
		},
		{
			slug: 'agents',
			title: 'Connect an AI agent',
			about: 'Let Claude, Cursor and others deploy and debug, within limits you set.'
		}
	];
</script>

<svelte:head><title>Documentation · Tramline</title></svelte:head>

<main class="mx-auto w-full max-w-4xl space-y-10 px-6 py-10">
	<header class="space-y-2">
		<h1 class="text-3xl font-semibold tracking-tight">Documentation</h1>
		<p class="text-muted-foreground">
			Everything here matches the version of Tramline you're running.
		</p>
	</header>

	<div class="grid gap-3 sm:grid-cols-2">
		{#each START as card (card.slug)}
			<a
				href={resolve('/(app)/docs/[...slug]', { slug: card.slug })}
				class="group rounded-xl border bg-card p-4 transition-colors hover:border-ring"
			>
				<div class="flex items-center gap-1.5 font-medium">
					{card.title}
					<ArrowRightIcon
						class="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
					/>
				</div>
				<p class="mt-1 text-sm text-muted-foreground">{card.about}</p>
			</a>
		{/each}
	</div>

	<!-- wide screens have the sidebar -->
	<div class="grid gap-x-8 gap-y-6 sm:grid-cols-2 md:grid-cols-3 lg:hidden">
		{#each DOCS_NAV as section (section.title)}
			<section>
				<h2 class="text-sm font-medium">{section.title}</h2>
				<ul class="mt-2 space-y-1.5 text-sm">
					{#each section.pages as page (page.slug)}
						<li>
							<a
								class="text-muted-foreground hover:text-foreground"
								href={resolve('/(app)/docs/[...slug]', { slug: page.slug })}>{page.title}</a
							>
						</li>
					{/each}
				</ul>
			</section>
		{/each}
	</div>
</main>
