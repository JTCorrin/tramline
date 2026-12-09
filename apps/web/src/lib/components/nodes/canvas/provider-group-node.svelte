<script lang="ts">
	import { Button } from '#lib/components/ui/button/index.js';
	import { cn } from '#lib/utils.js';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ServerIcon from '@lucide/svelte/icons/server';
	import { Handle, Position, type NodeProps } from '@xyflow/svelte';
	import { getNodesCanvasActions } from './actions';
	import type { ProviderGroupFlowNode } from './graph';
	import ProviderIcon from './provider-icon.svelte';

	let { data, selected }: NodeProps<ProviderGroupFlowNode> = $props();
	const actions = getNodesCanvasActions();

	const account = $derived(data.account);
	const adapterName = $derived(data.adapter?.name ?? account.adapter);
	const empty = $derived(
		data.nodeCount === 0 && data.poolCount === 0 && data.provisioningCount === 0
	);

	const summary = $derived.by(() => {
		const parts: string[] = [];
		parts.push(`${data.nodeCount} node${data.nodeCount === 1 ? '' : 's'}`);
		if (data.poolCount > 0) {
			parts.push(`${data.poolCount} pool${data.poolCount === 1 ? '' : 's'}`);
		}
		if (data.provisioningCount > 0) {
			parts.push(`${data.provisioningCount} starting`);
		}
		return parts.join(' · ');
	});
</script>

<div
	class={cn(
		'relative flex h-full w-full flex-col rounded-2xl border border-dashed bg-card/45 text-card-foreground shadow-sm backdrop-blur-[2px] transition-colors',
		selected
			? 'border-foreground/60 ring-2 ring-foreground/10'
			: 'border-border/80 hover:border-foreground/35'
	)}
	data-testid="provider-group-node"
	data-account={account.name}
	data-id={account.id}
>
	<header class="flex h-15 shrink-0 items-center gap-3 rounded-t-2xl border-b bg-card/85 px-4">
		<ProviderIcon kind={account.adapter} />
		<div class="min-w-0 flex-1">
			<div class="truncate text-sm font-semibold">{account.name}</div>
			<div class="truncate text-xs text-muted-foreground">{adapterName} · {summary}</div>
		</div>
		{#if data.canManage}
			<Button
				size="icon-sm"
				variant="outline"
				class="nodrag nopan size-7 shrink-0"
				aria-label="Add machine to {account.name}"
				title="Provision a machine on {account.name}"
				data-testid="provider-add-machine"
				onclick={(event) => {
					event.stopPropagation();
					actions.openProvisionMachine(account.id);
				}}
			>
				<PlusIcon class="size-3.5" />
			</Button>
		{/if}
	</header>

	{#if empty}
		<div class="flex flex-1 flex-col items-center justify-center gap-2.5 p-4 text-center">
			<p class="text-xs text-muted-foreground">No machines on {account.name} yet</p>
			{#if data.canManage}
				<div class="nodrag nopan flex items-center gap-2">
					<Button
						size="sm"
						variant="outline"
						class="h-7 text-xs"
						onclick={(event) => {
							event.stopPropagation();
							actions.openProvisionMachine(account.id);
						}}
					>
						<ServerIcon class="size-3.5" /> Add machine
					</Button>
					<Button
						size="sm"
						variant="ghost"
						class="h-7 text-xs"
						onclick={(event) => {
							event.stopPropagation();
							actions.openCreatePool(account.id);
						}}
					>
						<LayersIcon class="size-3.5" /> New pool
					</Button>
				</div>
			{/if}
		</div>
	{/if}

	<Handle type="target" position={Position.Left} class="opacity-0" isConnectable={false} />
	<Handle type="source" position={Position.Right} class="opacity-0" isConnectable={false} />
</div>
