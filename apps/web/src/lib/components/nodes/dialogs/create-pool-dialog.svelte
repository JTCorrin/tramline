<script lang="ts">
	import DocsLink from '#lib/components/docs/docs-link.svelte';
	import { untrack } from 'svelte';
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import PoolSizesField from '#lib/components/nodes/pool-sizes-field.svelte';
	import { defaultOffer } from '#lib/offers.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type { AdapterAccount, AdapterOffer, AdapterRegion, NodePool } from '@tramline/contracts';
	import { toast } from 'svelte-sonner';

	let {
		open = $bindable(false),
		accounts,
		initialAccountId = null,
		oncreated
	}: {
		open?: boolean;
		accounts: AdapterAccount[];
		initialAccountId?: string | null;
		oncreated: (pool: NodePool) => void;
	} = $props();

	const HOURS_PER_MONTH = 730;
	const ALL = 'all';

	let busy = $state(false);
	let name = $state('');
	let account = $state('');
	let regions = $state<AdapterRegion[]>([]);
	let region = $state('');
	let offers = $state<AdapterOffer[]>([]);
	let offer = $state('');
	let extra = $state<string[]>([]);
	let scope = $state(ALL);
	let minNodes = $state(0);
	let maxNodes = $state(3);
	let idleMinutes = $state(15);
	let monthlyCap = $state('');
	let spot = $state(false);
	let envs = $state<{ id: string; label: string }[]>([]);

	const sizes = $derived(
		[offer, ...extra].map((id) => offers.find((o) => o.id === id)).filter((o) => !!o)
	);
	const spotOffered = $derived(!!sizes.length && sizes.every((o) => o.spotHourly != null));
	const useSpot = $derived(spot && spotOffered);
	// what a machine of its dearest size costs: the most it can pay
	const hourly = $derived.by(() => {
		const prices = sizes.map((o) => (useSpot ? o.spotHourly : o.hourly));
		return !prices.length || prices.some((p) => p == null)
			? null
			: Math.max(...(prices as number[]));
	});
	const money = (n: number) => `$${n.toFixed(2)}`;
	const perMonth = (h: number | null, machines: number) =>
		h === null ? null : h * HOURS_PER_MONTH * machines;
	const atMost = $derived.by(() => {
		const max = perMonth(hourly, maxNodes);
		const cap = Number(monthlyCap) || null;
		return max === null ? null : cap !== null ? Math.min(max, cap) : max;
	});

	// only on opening: the page refreshes its props while the dialog is open, and reading them
	// here would reset the form (and what was typed into it) on every refresh
	$effect(() => {
		if (!open) return;
		untrack(() => {
			name = '';
			scope = ALL;
			minNodes = 0;
			maxNodes = 3;
			idleMinutes = 15;
			monthlyCap = '';
			spot = false;
			const target =
				initialAccountId && accounts.some((a) => a.id === initialAccountId)
					? initialAccountId
					: (accounts[0]?.id ?? '');
			if (target) void chooseAccount(target);
			if (!envs.length) void loadEnvs();
		});
	});

	async function loadEnvs() {
		try {
			const projects = await api().projects.getAll();
			const lists = await Promise.all(
				projects.map(async (p) =>
					(await api().environments.getAll({ projectId: p.id })).map((e) => ({
						id: e.id,
						label: `${p.name} / ${e.name}`
					}))
				)
			);
			envs = lists.flat();
		} catch (error) {
			reportError(error);
		}
	}

	async function chooseAccount(value: string) {
		account = value;
		regions = [];
		offers = [];
		region = '';
		offer = '';
		extra = [];
		try {
			regions = await api().adapters.regions(value);
			if (regions[0]) await chooseRegion(regions[0].id);
		} catch (error) {
			reportError(error);
		}
	}

	async function chooseRegion(value: string) {
		region = value;
		offer = '';
		extra = [];
		try {
			offers = await api().adapters.offers(account, value);
			offer = defaultOffer(offers);
		} catch (error) {
			reportError(error);
		}
	}

	function costLine(machines: number, h: number | null, cap: number | null) {
		const max = perMonth(h, machines);
		if (max === null) return `up to ${machines} machine${machines === 1 ? '' : 's'}`;
		if (sizes.length > 1) {
			const limit = cap !== null && cap < max ? ` (capped at ${money(cap)})` : '';
			return `up to ${machines} machine${machines === 1 ? '' : 's'}, about ${money(max)} a month if all are its dearest size${limit}`;
		}
		const limit = cap !== null && cap < max ? ` (capped at ${money(cap)})` : '';
		return `up to ${machines} machine${machines === 1 ? '' : 's'}, about ${money(max)} a month${limit}`;
	}

	async function create(event: SubmitEvent) {
		event.preventDefault();
		const cap = Number(monthlyCap) || null;
		if (
			maxNodes > 0 &&
			!(await confirmAction({
				title: `Create pool ${name.trim()}?`,
				description: `Tramline will create and destroy ${useSpot ? 'spot machines' : 'machines'} on ${accounts.find((a) => a.id === account)?.name} by itself: ${costLine(maxNodes, hourly, cap)}${useSpot ? ' at today’s spot price' : ''}.`,
				confirmLabel: 'Create pool'
			}))
		)
			return;
		busy = true;
		try {
			const pool = await api().pools.create({
				name: name.trim(),
				account,
				region,
				...(extra.length ? { offers: [offer, ...extra] } : { offer }),
				environmentId: scope === ALL ? null : scope,
				minNodes,
				maxNodes,
				idleMinutes,
				monthlyCap: cap,
				spot: useSpot
			});
			open = false;
			oncreated(pool);
			toast.success(`Created pool ${pool.name}`);
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content
		class="max-h-[90svh] overflow-y-auto sm:max-w-lg"
		data-testid="create-pool-dialog"
	>
		<Dialog.Header>
			<Dialog.Title>New node pool</Dialog.Title>
			<Dialog.Description>
				Machines Tramline adds automatically when deployments need room, and destroys once idle.
				<DocsLink page="pools">About node pools</DocsLink>
			</Dialog.Description>
		</Dialog.Header>

		<form class="space-y-4 pt-2" onsubmit={create}>
			<div class="grid gap-3 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="dialog-pool-name">Name</Field.Label>
					<Input id="dialog-pool-name" placeholder="web" bind:value={name} required />
				</Field.Field>
				<Field.Field>
					<Field.Label for="dialog-pool-account">Account</Field.Label>
					<Select.Root type="single" value={account} onValueChange={chooseAccount}>
						<Select.Trigger id="dialog-pool-account" class="w-full" aria-label="Account">
							{accounts.find((a) => a.id === account)?.name ?? 'Choose…'}
						</Select.Trigger>
						<Select.Content>
							{#each accounts as option (option.id)}
								<Select.Item value={option.id}>{option.name}</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
				</Field.Field>
			</div>

			<Field.Field>
				<Field.Label for="dialog-pool-region">Region</Field.Label>
				<Select.Root type="single" value={region} onValueChange={chooseRegion}>
					<Select.Trigger id="dialog-pool-region" class="w-full" aria-label="Region">
						{regions.find((r) => r.id === region)?.name ?? 'Loading…'}
					</Select.Trigger>
					<Select.Content>
						{#each regions as option (option.id)}
							<Select.Item value={option.id}>{option.name}</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</Field.Field>

			<PoolSizesField id="dialog-pool-size" {offers} bind:offer bind:extra />

			{#if spotOffered}
				<Field.Field>
					<label class="flex items-center gap-2 text-sm">
						<Switch bind:checked={spot} aria-label="Spot machines" />
						Spot machines
					</label>
					<Field.Description>
						Cheaper, but the provider can take them back at short notice. Only takes services that
						allow spot.
					</Field.Description>
				</Field.Field>
			{/if}

			<Field.Field>
				<Field.Label for="dialog-pool-scope">For</Field.Label>
				<Select.Root type="single" value={scope} onValueChange={(value) => (scope = value)}>
					<Select.Trigger id="dialog-pool-scope" class="w-full" aria-label="For">
						{scope === ALL
							? 'Every environment'
							: (envs.find((e) => e.id === scope)?.label ?? 'Choose…')}
					</Select.Trigger>
					<Select.Content>
						<Select.Item value={ALL}>Every environment</Select.Item>
						{#each envs as option (option.id)}
							<Select.Item value={option.id}>{option.label} only</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</Field.Field>

			<div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
				<Field.Field>
					<Field.Label for="dialog-pool-min">Minimum</Field.Label>
					<Input id="dialog-pool-min" type="number" min="0" max="50" bind:value={minNodes} />
				</Field.Field>
				<Field.Field>
					<Field.Label for="dialog-pool-max">Maximum</Field.Label>
					<Input id="dialog-pool-max" type="number" min="0" max="50" bind:value={maxNodes} />
				</Field.Field>
				<Field.Field>
					<Field.Label for="dialog-pool-idle">Idle min</Field.Label>
					<Input id="dialog-pool-idle" type="number" min="5" bind:value={idleMinutes} />
				</Field.Field>
				<Field.Field>
					<Field.Label for="dialog-pool-cap">Cap ($/mo)</Field.Label>
					<Input
						id="dialog-pool-cap"
						type="number"
						min="1"
						placeholder="None"
						bind:value={monthlyCap}
					/>
				</Field.Field>
			</div>

			<p class="text-xs text-muted-foreground" data-testid="pool-cost">
				{#if atMost !== null}
					At most about {money(atMost)} a month. Machines are destroyed after {idleMinutes} minutes with
					nothing on them (never below minimum or holding data).
				{:else}
					This provider doesn't say what its machines cost.
				{/if}
			</p>

			<Dialog.Footer>
				<Button variant="ghost" type="button" onclick={() => (open = false)}>Cancel</Button>
				<Button type="submit" disabled={busy || !offer}>
					{#if busy}<Loader2Icon class="size-4 animate-spin" />{/if}
					Create pool
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
