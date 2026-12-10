<script lang="ts">
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import type { ServiceKind } from '@tramline/contracts';

	/**
	 * Confirms deleting a service. A bucket's objects go with it, so its name
	 * has to be typed first, and is sent along as `confirm`.
	 */
	let {
		open = $bindable(false),
		service,
		ondelete
	}: {
		open?: boolean;
		service: { name: string; kind: ServiceKind } | undefined;
		ondelete: (confirm: string | null) => void;
	} = $props();

	let typed = $state('');
	const bucket = $derived(service?.kind === 'bucket');
	const ready = $derived(!bucket || typed === service?.name);

	$effect(() => {
		if (!open) typed = '';
	});
</script>

<AlertDialog.Root bind:open>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>Delete {service?.name}?</AlertDialog.Title>
			<AlertDialog.Description>
				{#if bucket}
					This removes it from every environment immediately, and deletes its bucket in each, with
					every object in it. It cannot be undone.
				{:else}
					This removes it from every environment immediately. It cannot be undone.
				{/if}
			</AlertDialog.Description>
		</AlertDialog.Header>
		{#if bucket}
			<label class="grid gap-2 text-sm">
				<span>Type <strong>{service?.name}</strong> to confirm</span>
				<Input bind:value={typed} autocomplete="off" aria-label="Bucket name" />
			</label>
		{/if}
		<AlertDialog.Footer>
			<AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action
				variant="destructive"
				disabled={!ready}
				onclick={() => {
					// before closing: closing can clear what the caller was deleting
					ondelete(bucket ? typed : null);
					open = false;
				}}
			>
				Delete {bucket ? 'bucket' : 'service'}
			</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
