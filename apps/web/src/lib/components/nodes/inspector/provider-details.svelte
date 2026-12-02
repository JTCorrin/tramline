<script lang="ts">
	import { api } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import { timeAgo } from '#lib/format.js';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ServerIcon from '@lucide/svelte/icons/server';
	import type {
		AdapterAccount,
		AdapterInfo,
		LeftoverMachine,
		NodePool,
		NodeSummary,
		ProvisioningNode
	} from '@tramline/contracts';
	import { toast } from 'svelte-sonner';
	import type { Selection } from '../canvas/graph';

	let {
		account,
		adapter,
		nodes,
		provisioning,
		pools,
		canManage,
		onselect,
		onprovision,
		oncreatePool,
		onedit,
		onremove,
		ondestroyProvisioning
	}: {
		account: AdapterAccount;
		adapter: AdapterInfo | null;
		nodes: NodeSummary[];
		provisioning: ProvisioningNode[];
		pools: NodePool[];
		canManage: boolean;
		onselect: (sel: Selection) => void;
		onprovision: () => void;
		oncreatePool: () => void;
		onedit: () => void;
		onremove: () => void;
		ondestroyProvisioning: (pending: ProvisioningNode) => void;
	} = $props();

	let tab = $state('machines');
	let leftovers = $state<LeftoverMachine[] | null>(null);

	const accountNodes = $derived(nodes.filter((n) => n.account?.id === account.id));
	const accountPending = $derived(provisioning.filter((p) => p.account.id === account.id));
	const accountPools = $derived(pools.filter((p) => p.account.id === account.id));

	async function test() {
		try {
			await api().adapters.test(account.id);
			toast.success(`${account.name}: connected`);
		} catch (error) {
			reportError(error);
		}
	}

	async function findLeftovers() {
		try {
			leftovers = await api().adapters.leftovers(account.id);
			if (!leftovers.length) toast.success(`${account.name}: no leftover machines`);
		} catch (error) {
			reportError(error);
		}
	}

	async function destroyLeftover(machine: LeftoverMachine) {
		if (
			!(await confirmAction({
				title: `Destroy ${machine.name}?`,
				description: `This machine on ${account.name} will be destroyed. No node uses it.`,
				confirmLabel: 'Destroy',
				destructive: true
			}))
		)
			return;
		try {
			await api().adapters.destroyLeftover(account.id, machine.id);
			leftovers = (leftovers ?? []).filter((m) => m.id !== machine.id);
		} catch (error) {
			reportError(error);
		}
	}
</script>

<Tabs.Root bind:value={tab} class="flex min-h-0 flex-1 flex-col gap-0">
	<Tabs.List class="mx-4 mt-3">
		<Tabs.Trigger value="machines">
			Machines ({accountNodes.length + accountPending.length})
		</Tabs.Trigger>
		<Tabs.Trigger value="pools">Pools ({accountPools.length})</Tabs.Trigger>
		{#if canManage}
			<Tabs.Trigger value="settings">Settings</Tabs.Trigger>
		{/if}
	</Tabs.List>

	<div class="min-h-0 flex-1 overflow-y-auto">
		<Tabs.Content value="machines" class="space-y-4 p-4 text-sm">
			{#if canManage}
				<div class="flex gap-2">
					<Button size="sm" variant="outline" onclick={onprovision}>
						<PlusIcon class="size-3.5" /> Add machine
					</Button>
				</div>
			{/if}

			{#if accountPending.length}
				<div class="space-y-2">
					<h3 class="text-xs font-medium text-muted-foreground">Provisioning</h3>
					<ul class="divide-y rounded-lg border" data-testid="provider-provisioning-list">
						{#each accountPending as pending (pending.id)}
							<li
								class="flex flex-wrap items-center gap-2 px-3 py-2"
								data-testid="provisioning-node"
							>
								<button
									type="button"
									class="font-medium hover:underline"
									onclick={() => onselect({ kind: 'provisioning', id: pending.id })}
								>
									{pending.name}
								</button>
								<span class="text-xs text-muted-foreground">
									{pending.account.name}{pending.offer ? ` · ${pending.offer}` : ''} · created
									{timeAgo(pending.createdAt)}
								</span>
								{#if pending.expired}
									<Badge variant="destructive">Never enrolled</Badge>
								{:else}
									<Badge variant="secondary">Waiting to enroll</Badge>
								{/if}
								{#if canManage}
									<Button
										class="ml-auto"
										size="sm"
										variant="ghost"
										onclick={() => ondestroyProvisioning(pending)}
									>
										Destroy
									</Button>
								{/if}
							</li>
						{/each}
					</ul>
				</div>
			{/if}

			{#if accountNodes.length}
				<div class="space-y-2">
					<h3 class="text-xs font-medium text-muted-foreground">Enrolled machines</h3>
					<ul class="divide-y rounded-lg border">
						{#each accountNodes as node (node.id)}
							<li>
								<button
									type="button"
									class="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-accent/50"
									onclick={() => onselect({ kind: 'machine', id: node.id })}
								>
									<ServerIcon class="size-3.5 text-muted-foreground" />
									<span class="font-medium">{node.name}</span>
									<span class="text-xs text-muted-foreground">{node.status}</span>
									<span class="ml-auto text-xs text-muted-foreground">
										{node.deployments} dep{node.deployments === 1 ? '' : 's'}
									</span>
								</button>
							</li>
						{/each}
					</ul>
				</div>
			{:else if !accountPending.length}
				<p class="text-xs text-muted-foreground">
					No machines created on {account.name} yet.
				</p>
			{/if}
		</Tabs.Content>

		<Tabs.Content value="pools" class="space-y-4 p-4 text-sm">
			{#if canManage}
				<Button size="sm" variant="outline" onclick={oncreatePool}>
					<LayersIcon class="size-3.5" /> New pool
				</Button>
			{/if}

			{#if accountPools.length}
				<ul class="divide-y rounded-lg border">
					{#each accountPools as pool (pool.id)}
						<li>
							<button
								type="button"
								class="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-accent/50"
								onclick={() => onselect({ kind: 'pool', id: pool.id })}
							>
								<LayersIcon class="size-3.5 text-muted-foreground" />
								<span class="font-medium">{pool.name}</span>
								<span class="text-xs text-muted-foreground">
									{pool.region} · {pool.offer.name}
								</span>
								<span class="ml-auto text-xs text-muted-foreground">
									{pool.nodes.length}/{pool.minNodes}–{pool.maxNodes}
								</span>
							</button>
						</li>
					{/each}
				</ul>
			{:else}
				<p class="text-xs text-muted-foreground">
					No node pools on {account.name} yet.
				</p>
			{/if}
		</Tabs.Content>

		{#if canManage}
			<Tabs.Content value="settings" class="space-y-4 p-4 text-sm" data-testid="provider-settings">
				{#if adapter?.description}
					<p class="text-xs text-muted-foreground">{adapter.description}</p>
				{/if}

				<div class="flex flex-wrap gap-2">
					<Button size="sm" variant="outline" onclick={test}>Test connection</Button>
					<Button
						size="sm"
						variant="outline"
						title="Machines with Tramline's tag that no node accounts for"
						onclick={findLeftovers}
					>
						Find leftovers
					</Button>
					<Button size="sm" variant="outline" onclick={onedit}>Edit</Button>
					<Button size="sm" variant="destructive" onclick={onremove}>Remove</Button>
				</div>

				{#if leftovers && leftovers.length > 0}
					<div class="space-y-2">
						<h3 class="text-xs font-medium text-muted-foreground">Leftover machines</h3>
						<ul class="divide-y rounded-lg border text-xs" data-testid="leftovers">
							{#each leftovers as machine (machine.id)}
								<li class="flex items-center gap-2 px-3 py-2">
									<span class="text-amber-400">Leftover:</span>
									<span class="font-medium">{machine.name}</span>
									<span class="text-muted-foreground">
										{[machine.region, machine.status, machine.address].filter(Boolean).join(' · ')}
									</span>
									<Button
										class="ml-auto"
										size="sm"
										variant="ghost"
										onclick={() => destroyLeftover(machine)}
									>
										Destroy
									</Button>
								</li>
							{/each}
						</ul>
					</div>
				{/if}
			</Tabs.Content>
		{/if}
	</div>
</Tabs.Root>
