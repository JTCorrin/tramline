<script lang="ts">
	import { api } from '#lib/api.js';
	import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { reportError } from '#lib/forms.js';
	import type { Workspace } from '#lib/resources/workspace.svelte.js';
	import CheckIcon from '@lucide/svelte/icons/check';
	import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import LayoutTemplateIcon from '@lucide/svelte/icons/layout-template';
	import GitPullRequestIcon from '@lucide/svelte/icons/git-pull-request';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import PreviewsDialog from './previews-dialog.svelte';
	import SaveTemplateDialog from '#lib/components/templates/save-template-dialog.svelte';

	let { workspace }: { workspace: Workspace } = $props();

	let creating = $state(false);
	let savingTemplate = $state(false);
	let previewing = $state(false);
	let name = $state('');
	/** An environment to duplicate, or '' to start fresh. */
	let copyFrom = $state('');
	const copied = $derived(workspace.environments.find((env) => env.id === copyFrom));

	async function create(event: SubmitEvent) {
		event.preventDefault();
		try {
			const env = await api().environments.create({
				projectId: workspace.project.id,
				name,
				copyFrom: copyFrom || undefined
			});
			await workspace.refreshEnvironments();
			await workspace.selectEnvironment(env.id);
			creating = false;
			name = '';
			copyFrom = '';
		} catch (error) {
			reportError(error);
		}
	}
</script>

<DropdownMenu.Root>
	<DropdownMenu.Trigger
		class={buttonVariants({ variant: 'outline', size: 'sm' })}
		data-testid="environment-switcher"
	>
		<LayersIcon class="text-muted-foreground" />
		{workspace.environment.name}
		<ChevronsUpDownIcon class="text-muted-foreground" />
	</DropdownMenu.Trigger>
	{#if workspace.environment.pullRequest}
		<!-- eslint-disable svelte/no-navigation-without-resolve -- the pull request on GitHub -->
		<a
			class="text-xs text-muted-foreground underline-offset-4 hover:underline"
			href={workspace.environment.pullRequest.url}
			target="_blank"
			rel="noreferrer"
		>
			PR #{workspace.environment.pullRequest.number}
		</a>
		<!-- eslint-enable svelte/no-navigation-without-resolve -->
	{/if}
	<DropdownMenu.Content align="start" class="w-56">
		<DropdownMenu.Label>Environments</DropdownMenu.Label>
		{#each workspace.environments as env (env.id)}
			<DropdownMenu.Item onSelect={() => workspace.selectEnvironment(env.id)}>
				{#if env.pullRequest}
					<GitPullRequestIcon class="text-muted-foreground" />
				{/if}
				<span class="truncate">{env.name}</span>
				{#if env.pullRequest}
					<span class="truncate text-xs text-muted-foreground">{env.pullRequest.branch}</span>
				{/if}
				{#if env.id === workspace.environmentId}<CheckIcon class="ml-auto" />{/if}
			</DropdownMenu.Item>
		{/each}
		<DropdownMenu.Separator />
		<DropdownMenu.Item onSelect={() => (creating = true)}>
			<PlusIcon /> New environment
		</DropdownMenu.Item>
		<DropdownMenu.Item onSelect={() => (previewing = true)}>
			<GitPullRequestIcon /> Pull request previews…
		</DropdownMenu.Item>
		<DropdownMenu.Item onSelect={() => (savingTemplate = true)}>
			<LayoutTemplateIcon /> Save as template…
		</DropdownMenu.Item>
	</DropdownMenu.Content>
</DropdownMenu.Root>

<Dialog.Root bind:open={creating}>
	<Dialog.Content class="sm:max-w-sm">
		<form onsubmit={create}>
			<Dialog.Header>
				<Dialog.Title>New environment</Dialog.Title>
				<Dialog.Description>
					{#if copied}
						A copy of {copied.name}: every service with its config and variables. Databases get new
						credentials and start empty; domains and volumes are not copied.
					{:else}
						Starts with every service, configured like {workspace.environments[0]?.name}. Variables
						are not copied, but databases get their own credentials.
					{/if}
				</Dialog.Description>
			</Dialog.Header>
			<Field.Group class="py-4">
				<Field.Field>
					<Field.Label for="env-name">Name</Field.Label>
					<Input id="env-name" placeholder="staging" required bind:value={name} />
				</Field.Field>
				<Field.Field>
					<Field.Label>Start from</Field.Label>
					<Select.Root type="single" bind:value={copyFrom}>
						<Select.Trigger class="w-full" aria-label="Start from">
							{copied ? `A copy of ${copied.name}` : 'Fresh'}
						</Select.Trigger>
						<Select.Content>
							<Select.Item value="">Fresh</Select.Item>
							{#each workspace.environments as env (env.id)}
								<Select.Item value={env.id}>A copy of {env.name}</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
				</Field.Field>
			</Field.Group>
			<Dialog.Footer><Button type="submit">Create environment</Button></Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>

<PreviewsDialog bind:open={previewing} {workspace} />

<SaveTemplateDialog
	bind:open={savingTemplate}
	environmentId={workspace.environmentId}
	environmentName={workspace.environment.name}
	projectName={workspace.project.name}
/>
