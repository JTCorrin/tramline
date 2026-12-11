<script lang="ts">
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { money } from '#lib/format.js';
	import { cn } from '#lib/utils.js';
	import AlertTriangleIcon from '@lucide/svelte/icons/alert-triangle';
	import CpuIcon from '@lucide/svelte/icons/cpu';
	import ServerIcon from '@lucide/svelte/icons/server';
	import { Handle, Position, type NodeProps } from '@xyflow/svelte';
	import type { MachineFlowNode } from './graph';

	let { data, selected }: NodeProps<MachineFlowNode> = $props();
	const node = $derived(data.node);

	const STATUS_DOT = { online: 'bg-emerald-400', offline: 'bg-zinc-500', error: 'bg-red-500' };
	const percent = (used: number, total: number | null) =>
		total ? Math.min(100, Math.round((used / total) * 100)) : 0;

	const warningText = $derived.by(() => {
		if (node.error) return node.error;
		if (data.alerts.length) return data.alerts.map((a) => a.message).join('; ');
		if (node.mesh?.unreachable.length) {
			return `Can't reach ${node.mesh.unreachable.join(', ')}`;
		}
		if (
			node.status === 'online' &&
			node.containment &&
			node.containment.state !== 'active' &&
			node.containment.state !== 'starting'
		) {
			return 'Service containers are not contained';
		}
		if (node.gpus.length && !node.gpuRuntime && node.status === 'online') {
			return 'NVIDIA container toolkit is not configured';
		}
		return null;
	});
</script>

<div
	class={cn(
		'relative w-66 rounded-xl border bg-card p-3.5 text-card-foreground shadow-sm transition-colors',
		selected ? 'border-foreground/60 ring-2 ring-foreground/10' : 'hover:border-foreground/30'
	)}
	data-testid="machine-node"
	data-node={node.name}
>
	<div class="flex items-center gap-2.5">
		<span
			class="flex size-7 shrink-0 items-center justify-center rounded-md border bg-muted text-muted-foreground"
		>
			<ServerIcon class="size-3.5" />
		</span>
		<div class="min-w-0 flex-1">
			<div class="flex items-center gap-1.5">
				<span class="truncate text-sm font-medium">{node.name}</span>
				<span
					class={cn('size-2 shrink-0 rounded-full', STATUS_DOT[node.status])}
					title={node.status}
				></span>
			</div>
			<div class="truncate text-[11px] text-muted-foreground">
				{data.adapterName ?? (node.account ? node.account.name : 'Manual')}
				{#if node.pool}· {node.pool.name}{/if}
				· {node.status}
			</div>
		</div>
		{#if warningText}
			<span class="shrink-0 text-amber-500" title={warningText} data-testid="machine-warning">
				<AlertTriangleIcon class="size-3.5" />
			</span>
		{/if}
	</div>

	{#if node.cpus || node.memoryMb}
		<div class="mt-2.5 grid grid-cols-2 gap-2">
			{#if node.cpus}
				<div class="space-y-1">
					<div class="h-1 overflow-hidden rounded-full bg-muted">
						<div
							class="h-full bg-foreground/60"
							style="width: {percent(node.allocatedCpus, node.cpus)}%"
						></div>
					</div>
					<div class="text-[10px] text-muted-foreground">
						CPU {percent(node.allocatedCpus, node.cpus)}% ({node.cpus})
					</div>
				</div>
			{/if}
			{#if node.memoryMb}
				<div class="space-y-1">
					<div class="h-1 overflow-hidden rounded-full bg-muted">
						<div
							class="h-full bg-foreground/60"
							style="width: {percent(node.allocatedMemoryMb, node.memoryMb)}%"
						></div>
					</div>
					<div class="text-[10px] text-muted-foreground">
						RAM {percent(node.allocatedMemoryMb, node.memoryMb)}%
					</div>
				</div>
			{/if}
		</div>
	{/if}

	<div class="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
		{#if node.machineAction?.state === 'working' || node.machineAction?.state === 'waiting'}
			<Badge variant="secondary" class="h-4.5 px-1.5 text-[10px]"
				>{node.machineAction.kind === 'resize' ? 'Changing size' : 'Restarting'}</Badge
			>
		{/if}
		{#if node.reclaimedAt}
			<Badge variant="secondary" class="h-4.5 px-1.5 text-[10px]">Taken back</Badge>
		{:else if node.draining}
			<Badge variant="secondary" class="h-4.5 px-1.5 text-[10px]">Draining</Badge>
		{:else if node.cordoned}
			<Badge variant="secondary" class="h-4.5 px-1.5 text-[10px]">Cordoned</Badge>
		{/if}
		{#if node.edge}
			<Badge variant="outline" class="h-4.5 px-1.5 text-[10px]">Edge</Badge>
		{/if}
		{#if node.spot}
			<Badge variant="outline" class="h-4.5 px-1.5 text-[10px]">Spot</Badge>
		{/if}
		{#if node.gpus.length}
			<span class="inline-flex items-center gap-0.5 text-[10px]">
				<CpuIcon class="size-3" />
				{node.gpus.length}×
			</span>
		{/if}
		<span class="ml-auto flex items-center gap-1.5 tabular-nums">
			<span>{node.deployments} dep{node.deployments === 1 ? '' : 's'}</span>
			{#if node.cost.monthly !== null}
				<span>· {money(node.cost.monthly)}/mo</span>
			{/if}
		</span>
	</div>

	<Handle type="target" position={Position.Left} class="opacity-0" isConnectable={false} />
	<Handle type="source" position={Position.Right} class="opacity-0" isConnectable={false} />
</div>
