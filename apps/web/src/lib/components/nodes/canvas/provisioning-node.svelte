<script lang="ts">
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { timeAgo } from '#lib/format.js';
	import { cn } from '#lib/utils.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import ServerCrashIcon from '@lucide/svelte/icons/server-crash';
	import { Handle, Position, type NodeProps } from '@xyflow/svelte';
	import type { ProvisioningFlowNode } from './graph';

	let { data, selected }: NodeProps<ProvisioningFlowNode> = $props();
	const pending = $derived(data.pending);
</script>

<div
	class={cn(
		'relative w-66 rounded-xl border border-dashed bg-card/85 p-3.5 text-card-foreground shadow-sm transition-colors',
		selected ? 'border-foreground/60 ring-2 ring-foreground/10' : 'hover:border-foreground/30'
	)}
	data-testid="provisioning-canvas-node"
	data-node={pending.name}
>
	<div class="flex items-center gap-2.5">
		<span
			class="flex size-7 shrink-0 items-center justify-center rounded-md border bg-muted text-muted-foreground"
		>
			{#if pending.expired}
				<ServerCrashIcon class="size-3.5 text-red-400" />
			{:else}
				<Loader2Icon class="size-3.5 animate-spin" />
			{/if}
		</span>
		<div class="min-w-0 flex-1">
			<div class="truncate text-sm font-medium">{pending.name}</div>
			<div class="truncate text-[11px] text-muted-foreground">
				{pending.account.name}{pending.offer ? ` · ${pending.offer}` : ''}
			</div>
		</div>
	</div>

	<div class="mt-3 flex items-center justify-between gap-2 text-[11px]">
		{#if pending.expired}
			<Badge variant="destructive" class="h-5 px-1.5 text-[10px]">Never enrolled</Badge>
		{:else}
			<Badge variant="secondary" class="h-5 px-1.5 text-[10px]">Waiting to enroll</Badge>
		{/if}
		<span class="text-muted-foreground">{timeAgo(pending.createdAt)}</span>
	</div>

	<Handle type="target" position={Position.Left} class="opacity-0" isConnectable={false} />
	<Handle type="source" position={Position.Right} class="opacity-0" isConnectable={false} />
</div>
