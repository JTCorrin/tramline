<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import { reportError } from '#lib/forms.js';
	import ListChecksIcon from '@lucide/svelte/icons/list-checks';
	import type { Project } from '@tramline/contracts';

	/** Offers a docs page's guide, to follow on a project's canvas. */
	let { guide }: { guide: { id: string; title: string } } = $props();

	let projects = $state<Project[]>();
	let adding = $state(false);

	const load = () =>
		api()
			.projects.getAll()
			.then((list) => (projects = list), reportError);

	async function add(project: Project) {
		adding = true;
		try {
			const client = api();
			const [environment] = await client.environments.getAll({ projectId: project.id });
			const added = await client.guides.add(environment!.id, { guide: guide.id });
			const path = resolve('/(app)/project/[id]', { id: project.id });
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved above, with a query
			await goto(`${path}?env=${environment!.id}&guide=${added.id}`);
		} catch (error) {
			reportError(error);
		} finally {
			adding = false;
		}
	}
</script>

<div
	class="mb-8 flex max-w-3xl flex-wrap items-center gap-3 rounded-lg border border-sky-500/40 bg-sky-500/5 px-4 py-3 text-sm"
	data-testid="docs-guide"
>
	<ListChecksIcon class="size-4 shrink-0 text-sky-500" />
	<div class="min-w-0 flex-1">
		<div class="font-medium">{guide.title}</div>
		<div class="text-xs text-muted-foreground">
			Follow it on your canvas. Steps tick themselves off as you go.
		</div>
	</div>
	<DropdownMenu.Root onOpenChange={(open) => open && load()}>
		<DropdownMenu.Trigger>
			{#snippet child({ props })}
				<Button {...props} size="sm" variant="outline" disabled={adding}>Put on my canvas</Button>
			{/snippet}
		</DropdownMenu.Trigger>
		<DropdownMenu.Content align="end" class="max-h-72 w-56 overflow-y-auto">
			{#each projects ?? [] as project (project.id)}
				<DropdownMenu.Item onSelect={() => add(project)}>
					<span class="truncate">{project.name}</span>
				</DropdownMenu.Item>
			{:else}
				<DropdownMenu.Item disabled>
					{projects ? 'Create a project first' : 'Loading…'}
				</DropdownMenu.Item>
			{/each}
		</DropdownMenu.Content>
	</DropdownMenu.Root>
</div>
