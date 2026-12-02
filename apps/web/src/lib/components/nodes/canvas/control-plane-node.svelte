<script lang="ts">
	import Logo from '#lib/components/logo.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { cn } from '#lib/utils.js';
	import AlertTriangleIcon from '@lucide/svelte/icons/alert-triangle';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import { Handle, Position, type NodeProps } from '@xyflow/svelte';
	import { getNodesCanvasActions } from './actions';
	import type { ControlPlaneFlowNode } from './graph';

	let { data, selected }: NodeProps<ControlPlaneFlowNode> = $props();
	const actions = getNodesCanvasActions();

	const STATUS_DOT = { online: 'bg-emerald-400', offline: 'bg-zinc-500', error: 'bg-red-500' };
	const local = $derived(data.localNode);
	const subtitle = $derived.by(() => {
		if (data.access?.tunnel) return 'Via Cloudflare tunnel';
		if (data.access?.agentUrl) return data.access.agentUrl.replace(/^https?:\/\//, '');
		return data.origin.replace(/^https?:\/\//, '') || 'This dashboard';
	});
</script>

<div
	class={cn(
		'relative w-66 rounded-xl border bg-card p-4 text-card-foreground shadow-sm transition-colors',
		selected ? 'border-foreground/60 ring-2 ring-foreground/10' : 'hover:border-foreground/30'
	)}
	data-testid="control-plane-node"
>
	<div class="flex items-center gap-3">
		<Logo class="shrink-0 [&_svg]:size-8" />
		<div class="min-w-0 flex-1">
			<div class="truncate text-sm font-semibold">Tramline Control Plane</div>
			<div class="truncate font-mono text-xs text-muted-foreground">{subtitle}</div>
		</div>
	</div>

	<div class="mt-3.5 flex flex-wrap items-center gap-1.5 text-xs">
		{#if local}
			<span
				class="inline-flex items-center gap-1.5 rounded-full border bg-muted/40 px-2 py-0.5 text-[11px]"
				data-testid="local-node-status"
			>
				<span class={cn('size-1.5 rounded-full', STATUS_DOT[local.status])}></span>
				<span>local · {local.status}</span>
			</span>
			{#if local.deployments > 0}
				<span class="text-[11px] text-muted-foreground">
					{local.deployments} dep{local.deployments === 1 ? '' : 's'}
				</span>
			{/if}
			{#if local.cordoned}
				<Badge variant="secondary" class="h-5 px-1.5 text-[10px]">Cordoned</Badge>
			{/if}
			{#if local.edge}
				<Badge variant="outline" class="h-5 px-1.5 text-[10px]">Edge</Badge>
			{/if}
		{:else}
			<span class="text-[11px] text-muted-foreground">Control plane only</span>
		{/if}
		{#if data.alertCount > 0}
			<span
				class="ml-auto inline-flex items-center gap-1 text-[11px] text-amber-500"
				title="{data.alertCount} active alert{data.alertCount === 1 ? '' : 's'}"
			>
				<AlertTriangleIcon class="size-3.5" />
				{data.alertCount}
			</span>
		{/if}
	</div>

	{#if data.canManage}
		<button
			type="button"
			class="nodrag nopan absolute top-1/2 -right-3 flex size-6 -translate-y-1/2 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm transition-colors hover:border-foreground/50 hover:text-foreground"
			aria-label={data.access?.tunnel ? 'Add component' : 'Add Public Access Tunnel'}
			title={data.access?.tunnel ? 'Add component' : 'Add Public Access Tunnel'}
			data-testid="control-plane-add"
			onclick={(event) => {
				event.stopPropagation();
				if (!data.access?.tunnel) {
					actions.openAddPalette();
				} else {
					actions.openAddPalette();
				}
			}}
		>
			<PlusIcon class="size-3.5" />
		</button>
	{/if}

	<Handle type="source" position={Position.Right} class="opacity-0" isConnectable={false} />
</div>
