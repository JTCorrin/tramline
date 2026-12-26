<script lang="ts">
	import DocsLink from '#lib/components/docs/docs-link.svelte';
	import { providerDocs } from '#lib/docs/nav.js';
	import { untrack } from 'svelte';
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { reportError } from '#lib/forms.js';
	import ListChecksIcon from '@lucide/svelte/icons/list-checks';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type { AdapterAccount, AdapterInfo } from '@tramline/contracts';
	import { toast } from 'svelte-sonner';
	import CredentialForm from '../credential-form.svelte';

	let {
		open = $bindable(false),
		adapters,
		initialAdapterId = null,
		editing = null,
		onsaved,
		onguide
	}: {
		open?: boolean;
		adapters: AdapterInfo[];
		initialAdapterId?: string | null;
		editing?: AdapterAccount | null;
		onsaved: (account: AdapterAccount, created: boolean) => void;
		/** Puts the provider's guide on the canvas; null when it's there already. */
		onguide: (adapterId: string) => (() => void) | null;
	} = $props();

	const connectable = $derived(adapters.filter((a) => a.id !== 'manual'));

	let adapterId = $state('');
	let name = $state('');
	let values = $state<Record<string, string | number | boolean>>({});
	let busy = $state(false);
	const adapter = $derived(adapters.find((a) => a.id === adapterId));
	const guide = $derived(providerDocs(adapterId));
	const putGuide = $derived(adapterId ? onguide(adapterId) : null);

	// only on opening: the page refreshes its props while the dialog is open, and reading them
	// here would reset the form (and what was typed into it) on every refresh
	$effect(() => {
		if (!open) return;
		untrack(() => {
			if (editing) {
				adapterId = editing.adapter;
				name = editing.name;
				values = { ...(editing.credentials as Record<string, string | number | boolean>) };
			} else {
				adapterId = initialAdapterId ?? connectable[0]?.id ?? '';
				name = '';
				values = {};
			}
		});
	});

	async function save(event: SubmitEvent) {
		event.preventDefault();
		busy = true;
		try {
			if (editing) {
				const updated = await api().adapters.updateAccount(editing.id, {
					name: name.trim(),
					credentials: values
				});
				toast.success(`Saved ${updated.name}`);
				open = false;
				onsaved(updated, false);
			} else {
				const created = await api().adapters.connect({
					adapter: adapterId,
					name: name.trim(),
					credentials: values
				});
				toast.success(`Connected ${created.name}. Test it to check the credentials.`);
				open = false;
				onsaved(created, true);
			}
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="max-h-[90svh] overflow-y-auto sm:max-w-lg" data-testid="provider-dialog">
		<Dialog.Header>
			<Dialog.Title>
				{editing ? `Edit ${editing.name}` : `Connect ${adapter?.name ?? 'a compute provider'}`}
			</Dialog.Title>
			<Dialog.Description>
				Credentials are stored encrypted and secrets are never shown again.
				{#if guide}
					<DocsLink page={guide} anchor="quick-start">{adapter?.name} step by step</DocsLink>
				{/if}
			</Dialog.Description>
			{#if putGuide && !editing}
				<div>
					<Button
						size="sm"
						variant="outline"
						onclick={() => {
							open = false;
							putGuide();
						}}
					>
						<ListChecksIcon class="text-sky-500" /> Guide me on the canvas
					</Button>
				</div>
			{/if}
		</Dialog.Header>

		<form class="space-y-4 pt-2" onsubmit={save}>
			{#if !editing}
				<Field.Field>
					<Field.Label for="dialog-account-adapter">Provider</Field.Label>
					<Select.Root
						type="single"
						value={adapterId}
						onValueChange={(value) => {
							adapterId = value;
							values = {};
						}}
					>
						<Select.Trigger id="dialog-account-adapter" class="w-full" aria-label="Provider">
							{adapter?.name ?? 'Choose…'}
						</Select.Trigger>
						<Select.Content>
							{#each connectable as option (option.id)}
								<Select.Item value={option.id}>{option.name}</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
					{#if adapter}<Field.Description>{adapter.description}</Field.Description>{/if}
				</Field.Field>
			{/if}

			<Field.Field>
				<Field.Label for="dialog-account-name">Account name</Field.Label>
				<Input id="dialog-account-name" bind:value={name} placeholder="Home lab" required />
			</Field.Field>

			{#if adapter}
				<CredentialForm fields={adapter.fields} bind:values editing={editing !== null} />
			{/if}

			<Dialog.Footer>
				<Button variant="ghost" type="button" onclick={() => (open = false)}>Cancel</Button>
				<Button type="submit" disabled={busy || !adapterId}>
					{#if busy}<Loader2Icon class="size-4 animate-spin" />{/if}
					{editing ? 'Save' : 'Connect'}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
