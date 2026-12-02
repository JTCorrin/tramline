<script lang="ts">
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { money } from '#lib/format.js';
	import { cn } from '#lib/utils.js';
	import AlertTriangleIcon from '@lucide/svelte/icons/alert-triangle';
	import { Handle, Position, type NodeProps } from '@xyflow/svelte';
	import type { PoolFlowNode } from './graph';
	import ProviderIcon from './provider-icon.svelte';

	let { data, selected }: NodeProps<PoolFlowNode> = $props();
	const pool = $derived(data.pool);
</script>

<div
	class={cn(
		'relative w-66 rounded-xl border bg-card p-3.5 text-card-foreground shadow-sm transition-colors',
		selected ? 'border-foreground/60 ring-2 ring-foreground/10' : 'hover:border-foreground/30'
	)}
	data-testid="pool-node"
	data-pool={pool.name}
>
	<div class="flex items-center gap-2.5">
		<ProviderIcon kind="pool" class="size-7 [&_svg]:size-3.5" />
		<div class="min-w-0 flex-1">
			<div class="truncate text-sm font-medium">{pool.name}</div>
			<div class="truncate font-mono text-[11px] text-muted-foreground">
				{pool.region} · {pool.offer.name}
			</div>
		</div>
		{#if pool.error}
			<span class="text-red-400" title={pool.error}>
				<AlertTriangleIcon class="size-3.5" />
			</span>
		{/if}
	</div>

	<div class="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
		<Badge variant="secondary" class="h-5 px-1.5 text-[10px]">
			{pool.nodes.length}/{pool.minNodes}–{pool.maxNodes}
		</Badge>
		{#if pool.provisioning > 0}
			<span>{pool.provisioning} starting</span>
		{/if}
		{#if pool.spot}
			<Badge variant="outline" class="h-5 px-1.5 text-[10px]">Spot</Badge>
		{/if}
		{#if pool.removing}
			<Badge variant="secondary" class="h-5 px-1.5 text-[10px]">Removing</Badge>
		{/if}
		{#if pool.monthly}
			<span class="ml-auto tabular-nums">{money(pool.monthly.now)}/mo</span>
		{/if}
	</div>

	<Handle type="target" position={Position.Left} class="opacity-0" isConnectable={false} />
	<Handle type="source" position={Position.Right} class="opacity-0" isConnectable={false} />
</div>
