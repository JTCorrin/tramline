<script lang="ts">
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { formatMemory, tooSmall } from '#lib/offers.js';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import XIcon from '@lucide/svelte/icons/x';
	import { MAX_POOL_SIZES, type AdapterOffer } from '@tramline/contracts';

	/**
	 * The sizes a new node pool grows with: one to start, and up to
	 * `MAX_POOL_SIZES` in all. With several, the pool adds the cheapest one
	 * that fits the work waiting for it.
	 */
	let {
		offers,
		offer = $bindable(''),
		extra = $bindable<string[]>([]),
		id
	}: {
		offers: AdapterOffer[];
		/** The first size. */
		offer?: string;
		/** The other sizes. */
		extra?: string[];
		/** The first select's id, for its label. */
		id: string;
	} = $props();

	const chosen = $derived(offers.find((o) => o.id === offer));
	const taken = $derived(new Set([offer, ...extra]));
	const canAdd = $derived(1 + extra.length < MAX_POOL_SIZES && offers.length > taken.size);

	const describe = (o: AdapterOffer) =>
		[
			o.name,
			`${o.vcpus} vCPU`,
			formatMemory(o.memoryMb),
			o.hourly !== null ? `$${o.hourly.toFixed(3)}/h` : null
		]
			.filter(Boolean)
			.join(' · ');
	const label = (value: string) => {
		const o = offers.find((x) => x.id === value);
		return o ? describe(o) : offers.length ? 'Choose…' : 'No sizes here';
	};

	function add() {
		// the next bigger size not chosen yet, or any that's left
		const left = offers.filter((o) => !taken.has(o.id));
		const next =
			left.find((o) => o.memoryMb > (chosen?.memoryMb ?? 0) && !o.gpu === !chosen?.gpu) ?? left[0];
		if (next) extra = [...extra, next.id];
	}
</script>

<Field.Field>
	<Field.Label for={id}>{extra.length ? 'Sizes' : 'Size'}</Field.Label>
	<Select.Root type="single" value={offer} onValueChange={(value) => (offer = value)}>
		<Select.Trigger {id} class="w-full" aria-label="Size">{label(offer)}</Select.Trigger>
		<Select.Content>
			{#each offers as option (option.id)}
				<Select.Item value={option.id} disabled={extra.includes(option.id)}
					>{describe(option)}</Select.Item
				>
			{/each}
		</Select.Content>
	</Select.Root>
	{#each extra as value, i (value)}
		<div class="flex items-center gap-2" data-testid="pool-extra-size">
			<Select.Root
				type="single"
				{value}
				onValueChange={(next) => (extra = extra.map((v, j) => (j === i ? next : v)))}
			>
				<Select.Trigger class="w-full" aria-label={`Size ${i + 2}`}>{label(value)}</Select.Trigger>
				<Select.Content>
					{#each offers as option (option.id)}
						<Select.Item value={option.id} disabled={option.id !== value && taken.has(option.id)}
							>{describe(option)}</Select.Item
						>
					{/each}
				</Select.Content>
			</Select.Root>
			<Button
				variant="ghost"
				size="icon"
				type="button"
				aria-label={`Remove ${label(value)}`}
				onclick={() => (extra = extra.filter((_, j) => j !== i))}
			>
				<XIcon class="size-4" />
			</Button>
		</div>
	{/each}
	{#if canAdd}
		<Button variant="ghost" size="sm" type="button" class="w-fit" onclick={add}>
			<PlusIcon class="size-4" />
			Add a size
		</Button>
	{/if}
	{#if extra.length}
		<Field.Description>
			It adds the cheapest size that fits the deployment that has waited longest.
		</Field.Description>
	{/if}
	{#each [chosen, ...extra.map((v) => offers.find((o) => o.id === v))] as o, i (i)}
		{#if tooSmall(o)}
			<Field.Description class="text-amber-600 dark:text-amber-400" data-testid="too-small">
				{tooSmall(o)}
			</Field.Description>
		{/if}
	{/each}
</Field.Field>
