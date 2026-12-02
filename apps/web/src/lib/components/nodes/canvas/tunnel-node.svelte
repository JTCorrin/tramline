<script lang="ts">
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { cn } from '#lib/utils.js';
	import AlertTriangleIcon from '@lucide/svelte/icons/alert-triangle';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import { Handle, Position, type NodeProps } from '@xyflow/svelte';
	import { getNodesCanvasActions } from './actions';
	import type { TunnelFlowNode } from './graph';
	import ProviderIcon from './provider-icon.svelte';

	let { data, selected }: NodeProps<TunnelFlowNode> = $props();
	const actions = getNodesCanvasActions();
	const tunnel = $derived(data.tunnel);

	const STATUS: Record<
		string,
		{ label: string; dot: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }
	> = {
		healthy: { label: 'Connected', dot: 'bg-emerald-400', variant: 'default' },
		degraded: { label: 'Degraded', dot: 'bg-amber-400', variant: 'secondary' },
		down: { label: 'Down', dot: 'bg-red-500', variant: 'destructive' },
		inactive: { label: 'Waiting for connector', dot: 'bg-amber-400', variant: 'outline' },
		unknown: { label: 'Status unknown', dot: 'bg-zinc-400', variant: 'outline' }
	};

	const status = $derived(STATUS[tunnel.status] ?? STATUS.unknown!);
</script>

<div
	class={cn(
		'relative w-66 rounded-xl border bg-card p-4 text-card-foreground shadow-sm transition-colors',
		selected ? 'border-foreground/60 ring-2 ring-foreground/10' : 'hover:border-foreground/30'
	)}
	data-testid="tunnel-node"
>
	<div class="flex items-center gap-3">
		<ProviderIcon kind="tunnel" />
		<div class="min-w-0 flex-1">
			<div class="truncate text-sm font-medium">Public Access Tunnel</div>
			<div class="truncate font-mono text-xs text-muted-foreground">{tunnel.hostname}</div>
		</div>
	</div>

	<div class="mt-3.5 flex flex-wrap items-center gap-2 text-xs">
		<Badge
			variant={status.variant}
			class="h-5 gap-1.5 px-2 text-[11px]"
			data-testid="tunnel-status"
		>
			<span class={cn('size-1.5 rounded-full', status.dot)}></span>
			{status.label}
		</Badge>
		<span class="truncate text-[11px] text-muted-foreground">
			{tunnel.nodeName ? `via ${tunnel.nodeName}` : 'manual connector'}
		</span>
		{#if tunnel.connectorProblem}
			<span
				class="ml-auto text-amber-500"
				title={tunnel.connectorProblem}
				data-testid="tunnel-problem-indicator"
			>
				<AlertTriangleIcon class="size-3.5" />
			</span>
		{/if}
	</div>

	{#if data.canManage}
		<button
			type="button"
			class="nodrag nopan absolute top-1/2 -right-3 flex size-6 -translate-y-1/2 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm transition-colors hover:border-foreground/50 hover:text-foreground"
			aria-label="Add provider or machine"
			title="Add provider or machine"
			data-testid="tunnel-add"
			onclick={(event) => {
				event.stopPropagation();
				actions.openAddPalette();
			}}
		>
			<PlusIcon class="size-3.5" />
		</button>
	{/if}

	<Handle type="target" position={Position.Left} class="opacity-0" isConnectable={false} />
	<Handle type="source" position={Position.Right} class="opacity-0" isConnectable={false} />
</div>
