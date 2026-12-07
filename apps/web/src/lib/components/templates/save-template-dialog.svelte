<script lang="ts">
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { reportError } from '#lib/forms.js';
	import DownloadIcon from '@lucide/svelte/icons/download';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type { ExportedTemplate } from '@tramline/contracts';

	/**
	 * Saves an environment as one of the organization's templates, so its
	 * stack can be added to other projects from the gallery. What can't go in
	 * (services built from a repository, or never deployed) is listed after.
	 */
	let {
		open = $bindable(false),
		environmentId,
		environmentName,
		projectName
	}: {
		open?: boolean;
		environmentId: string;
		environmentName: string;
		projectName: string;
	} = $props();

	let name = $state('');
	let id = $state('');
	let idEdited = $state(false);
	let tagline = $state('');
	let description = $state('');
	let pending = $state(false);
	let saved = $state<ExportedTemplate | null>(null);

	/** A name as a template id: lowercase letters, numbers and dashes, starting with a letter. */
	const idOf = (text: string) =>
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^[^a-z]+/, '')
			.replace(/-+$/, '')
			.slice(0, 31);

	$effect(() => {
		if (!open) return;
		name = projectName;
		id = idOf(projectName);
		idEdited = false;
		tagline = `${projectName}, as it runs in ${environmentName}`;
		description = '';
		saved = null;
	});

	async function save(event: SubmitEvent) {
		event.preventDefault();
		pending = true;
		try {
			saved = await api().templates.export(environmentId, {
				id,
				name: name.trim(),
				tagline: tagline.trim(),
				description: description.trim(),
				save: true
			});
		} catch (error) {
			reportError(error);
		} finally {
			pending = false;
		}
	}

	/** The template as a `tramline.json`, to keep or edit and upload elsewhere. */
	const download = $derived(
		saved
			? URL.createObjectURL(
					new Blob([JSON.stringify(saved.template, null, '\t') + '\n'], {
						type: 'application/json'
					})
				)
			: null
	);
	$effect(() => {
		const url = download;
		return () => {
			if (url) URL.revokeObjectURL(url);
		};
	});
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="save-template">
		{#if saved}
			<Dialog.Header>
				<Dialog.Title>{saved.template.name} is saved</Dialog.Title>
				<Dialog.Description>
					{saved.saved && saved.saved.version > 1 ? `Version ${saved.saved.version}, in` : 'In'}
					your organization's templates: add it to any project from the gallery.
					{saved.template.services.length === 1
						? '1 service runs the image it last ran here'
						: `${saved.template.services.length} services run the images they last ran here`},
					pinned by digest.
				</Dialog.Description>
			</Dialog.Header>
			<div class="space-y-4 py-2 text-sm">
				{#if saved.leftOut.length}
					<div class="space-y-1">
						<div class="font-medium">Left out</div>
						<ul class="space-y-1 text-muted-foreground" data-testid="left-out">
							{#each saved.leftOut as item (item.service)}
								<li><span class="text-foreground">{item.service}</span>: {item.reason}</li>
							{/each}
						</ul>
					</div>
				{/if}
				{#if saved.template.questions.length}
					<div class="space-y-1">
						<div class="font-medium">Asked on install</div>
						<p class="text-muted-foreground">
							{saved.template.questions.map((q) => q.key).join(', ')}: the shared variables it uses.
						</p>
					</div>
				{/if}
				{#if saved.notes.length}
					<ul class="list-disc space-y-1 pl-5 text-muted-foreground">
						{#each saved.notes as note (note)}<li>{note}</li>{/each}
					</ul>
				{/if}
			</div>
			<Dialog.Footer>
				{#if download}
					<Button variant="outline" href={download} download="tramline.json">
						<DownloadIcon /> tramline.json
					</Button>
				{/if}
				<Button onclick={() => (open = false)}>Done</Button>
			</Dialog.Footer>
		{:else}
			<form onsubmit={save}>
				<Dialog.Header>
					<Dialog.Title>Save {environmentName} as a template</Dialog.Title>
					<Dialog.Description>
						Its services as they'd be on its next deploy, for your organization's gallery. Secrets
						aren't copied: each install makes its own. Volumes come empty.
					</Dialog.Description>
				</Dialog.Header>
				<Field.Group class="py-4">
					<Field.Field>
						<Field.Label for="tpl-name">Name</Field.Label>
						<Input
							id="tpl-name"
							required
							maxlength={60}
							bind:value={name}
							oninput={() => {
								if (!idEdited) id = idOf(name);
							}}
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="tpl-id">Id</Field.Label>
						<Input
							id="tpl-id"
							required
							pattern="[a-z][a-z0-9\-]{'{0,30}'}"
							bind:value={id}
							oninput={() => (idEdited = true)}
						/>
						<Field.Description
							>Saving with an id you've used replaces that template.</Field.Description
						>
					</Field.Field>
					<Field.Field>
						<Field.Label for="tpl-tagline">Tagline</Field.Label>
						<Input id="tpl-tagline" required maxlength={120} bind:value={tagline} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="tpl-description">Description</Field.Label>
						<Textarea id="tpl-description" maxlength={2000} rows={3} bind:value={description} />
					</Field.Field>
				</Field.Group>
				<Dialog.Footer>
					<Button type="submit" disabled={pending}>
						{#if pending}<Loader2Icon class="animate-spin" />{/if}
						Save template
					</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
