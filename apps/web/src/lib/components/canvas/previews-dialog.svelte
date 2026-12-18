<script lang="ts">
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { reportError } from '#lib/forms.js';
	import type { Workspace } from '#lib/resources/workspace.svelte.js';
	import { MAX_PREVIEWS, type PreviewSettings } from '@tramline/contracts';
	import { toast } from 'svelte-sonner';

	let { open = $bindable(false), workspace }: { open?: boolean; workspace: Workspace } = $props();

	let settings = $state<PreviewSettings>(null);
	let loaded = $state(false);
	let base = $state('');
	let max = $state(5);
	let saving = $state(false);

	/** Previews copy an environment of their own making, never another preview. */
	const bases = $derived(workspace.environments.filter((env) => !env.pullRequest));
	const baseName = $derived(bases.find((env) => env.id === base)?.name);
	const running = $derived(workspace.environments.filter((env) => env.pullRequest).length);

	$effect(() => {
		if (!open) return;
		loaded = false;
		api()
			.projects.previews(workspace.project.id)
			.then((current) => {
				settings = current;
				base = current?.baseEnvironmentId ?? bases[0]?.id ?? '';
				max = current?.maxPreviews ?? 5;
				loaded = true;
			})
			.catch(reportError);
	});

	async function save(event: SubmitEvent) {
		event.preventDefault();
		saving = true;
		try {
			settings = await api().projects.setPreviews(workspace.project.id, {
				baseEnvironmentId: base,
				maxPreviews: max
			});
			toast.success('Pull request previews are on');
			open = false;
		} catch (error) {
			reportError(error);
		} finally {
			saving = false;
		}
	}

	async function turnOff() {
		saving = true;
		try {
			await api().projects.disablePreviews(workspace.project.id);
			settings = null;
			toast.success('Pull request previews are off');
			open = false;
		} catch (error) {
			reportError(error);
		} finally {
			saving = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-md">
		<form onsubmit={save}>
			<Dialog.Header>
				<Dialog.Title>Pull request previews</Dialog.Title>
				<Dialog.Description>
					Each pull request into a branch {baseName ?? 'an environment'} deploys gets its own environment,
					<code>pr-&lt;number&gt;</code>: a copy of {baseName ?? 'it'} that builds the pull request's
					branch, with its own domains and empty databases. Pushes to the branch redeploy it, and closing
					the pull request deletes it. Pull requests from forks never get one.
				</Dialog.Description>
			</Dialog.Header>
			{#if loaded}
				<Field.Group class="py-4">
					<Field.Field>
						<Field.Label>Copy</Field.Label>
						<Select.Root type="single" bind:value={base}>
							<Select.Trigger class="w-full" aria-label="Environment to copy">
								{baseName ?? 'Choose an environment'}
							</Select.Trigger>
							<Select.Content>
								{#each bases as env (env.id)}
									<Select.Item value={env.id}>{env.name}</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
						<Field.Description>
							Previews get copies of its variables, so they run with the same keys.
						</Field.Description>
					</Field.Field>
					<Field.Field>
						<Field.Label for="previews-max">At most, at once</Field.Label>
						<Input
							id="previews-max"
							type="number"
							min={1}
							max={MAX_PREVIEWS}
							required
							bind:value={max}
						/>
						<Field.Description>
							{running} running now. Pull requests past this get no preview.
						</Field.Description>
					</Field.Field>
					{#if settings}
						<p class="text-xs text-muted-foreground">
							Turned on by {settings.enabledBy.name}; previews deploy as them. Saving makes that
							you.
						</p>
					{/if}
					<p class="text-xs text-muted-foreground">
						Your GitHub App needs the <strong>Pull requests (read)</strong> permission and the
						<strong>Pull request</strong> event. Apps created before previews existed don't have them:
						add both in the app's settings on GitHub, then accept the new permission on its installation.
					</p>
				</Field.Group>
				<Dialog.Footer>
					{#if settings}
						<Button type="button" variant="outline" disabled={saving} onclick={turnOff}>
							Turn off
						</Button>
					{/if}
					<Button type="submit" disabled={saving || !base}>
						{settings ? 'Save' : 'Turn on previews'}
					</Button>
				</Dialog.Footer>
			{/if}
		</form>
	</Dialog.Content>
</Dialog.Root>
