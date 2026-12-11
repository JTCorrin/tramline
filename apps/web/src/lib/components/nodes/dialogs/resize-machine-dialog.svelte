<script lang="ts">
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { reportError } from '#lib/forms.js';
	import { money } from '#lib/format.js';
	import { formatMemory } from '#lib/offers.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type { AdapterOffer, NodeSizes, NodeSummary } from '@tramline/contracts';

	let {
		open = $bindable(false),
		node,
		onupdated
	}: {
		open?: boolean;
		node: NodeSummary;
		onupdated: (node: NodeSummary) => void;
	} = $props();

	const HOURS_PER_MONTH = 730;
	let options = $state<NodeSizes | null>(null);
	let loadError = $state<string | null>(null);
	let offer = $state('');
	let busy = $state(false);

	$effect(() => {
		if (!open) return;
		options = null;
		loadError = null;
		offer = '';
		api()
			.nodes.sizes(node.id)
			.then((found) => (options = found))
			.catch(
				(error: unknown) => (loadError = error instanceof Error ? error.message : String(error))
			);
	});

	const monthly = (o: Pick<AdapterOffer, 'hourly'>) =>
		o.hourly === null ? 'price unknown' : `${money(o.hourly * HOURS_PER_MONTH)}/mo`;
	const describe = (o: AdapterOffer) =>
		[
			o.name,
			`${o.vcpus} vCPU`,
			formatMemory(o.memoryMb),
			o.diskGb ? `${o.diskGb} GB disk` : null,
			monthly(o)
		]
			.filter(Boolean)
			.join(' · ');

	const chosen = $derived(options?.sizes.find((o) => o.id === offer));
	const current = $derived(options?.current ?? null);
	const growsDisk = $derived(
		!!options?.growsDisk && !!chosen?.diskGb && !!current?.diskGb && chosen.diskGb > current.diskGb
	);

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (!chosen) return;
		busy = true;
		try {
			onupdated(await api().nodes.resize(node.id, { offer: chosen.id }));
			open = false;
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg" data-testid="resize-machine-dialog">
		<Dialog.Header>
			<Dialog.Title>Change {node.name}'s size</Dialog.Title>
			<Dialog.Description>
				{node.account?.name ?? 'Its provider'} moves the machine to another size in its region. Its disk,
				data and services stay.
			</Dialog.Description>
		</Dialog.Header>
		{#if loadError}
			<p class="text-sm text-red-400">{loadError}</p>
		{:else if !options}
			<p class="flex items-center gap-2 text-sm text-muted-foreground">
				<Loader2Icon class="size-4 animate-spin" /> Asking {node.account?.name ?? 'the provider'} for
				its sizes…
			</p>
		{:else}
			<form class="space-y-4" onsubmit={submit}>
				<p class="text-sm" data-testid="resize-current">
					Now: {current ? describe(current) : 'a size its provider no longer offers'}
				</p>
				<Field.Field>
					<Field.Label for="resize-size">New size</Field.Label>
					<Select.Root type="single" value={offer} onValueChange={(value) => (offer = value)}>
						<Select.Trigger id="resize-size" class="w-full" aria-label="New size">
							{chosen ? describe(chosen) : 'Choose…'}
						</Select.Trigger>
						<Select.Content>
							{#each options.sizes as option (option.id)}
								<Select.Item value={option.id} disabled={option.refused !== null}>
									<span class="flex flex-col">
										<span>{describe(option)}</span>
										{#if option.refused && option.id !== current?.id}
											<span class="text-xs text-muted-foreground">{option.refused}</span>
										{/if}
									</span>
								</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
				</Field.Field>
				{#if chosen}
					<ul
						class="list-disc space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 pl-7 text-xs text-amber-700 dark:text-amber-400"
						data-testid="resize-warnings"
					>
						<li>
							{node.name} stops while its size changes, so its services are down for a few minutes, then
							come back by themselves.
						</li>
						{#if options.addressMayChange}
							<li>
								Stopping it may give it a new public IP. Tramline points the mesh at the new one;
								update any DNS records that point at the machine yourself.
							</li>
						{/if}
						{#if growsDisk}
							<li>
								Its disk grows to {chosen.diskGb} GB for good, so it can't move back to a size with a
								smaller disk.
							</li>
						{/if}
						{#if !options.shrink}
							<li>{node.account?.name ?? 'Its provider'} only moves machines to bigger sizes.</li>
						{/if}
						{#if current && chosen.hourly !== null && current.hourly !== null}
							<li>It costs {monthly(chosen)} instead of {monthly(current)}.</li>
						{/if}
					</ul>
				{/if}
				<Dialog.Footer>
					<Button variant="ghost" type="button" onclick={() => (open = false)}>Cancel</Button>
					<Button type="submit" disabled={busy || !chosen}>
						{#if busy}<Loader2Icon class="size-4 animate-spin" />{/if}
						Change size
					</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
