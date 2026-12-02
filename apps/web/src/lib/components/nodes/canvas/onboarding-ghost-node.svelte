<script lang="ts">
	import PlusIcon from '@lucide/svelte/icons/plus';
	import { Handle, Position, type NodeProps } from '@xyflow/svelte';
	import { getNodesCanvasActions } from './actions';
	import type { GhostFlowNode } from './graph';

	let { data }: NodeProps<GhostFlowNode> = $props();
	const actions = getNodesCanvasActions();

	const isTunnel = $derived(data.kind === 'setup-tunnel');
</script>

<button
	type="button"
	class="nodrag group relative flex w-64 flex-col items-start rounded-xl border border-dashed border-muted-foreground/40 bg-background/60 p-4 text-left transition-colors hover:border-foreground/60 hover:bg-card/80"
	data-testid={isTunnel ? 'ghost-setup-tunnel' : 'ghost-add-provider'}
	onclick={(event) => {
		event.stopPropagation();
		if (isTunnel) {
			actions.openTunnelSetup();
		} else {
			actions.openAddPalette();
		}
	}}
>
	<div class="flex items-center gap-3">
		<span
			class="flex size-8 shrink-0 items-center justify-center rounded-md border border-dashed border-muted-foreground/50 text-muted-foreground transition-colors group-hover:border-foreground/60 group-hover:text-foreground"
		>
			<PlusIcon class="size-4" />
		</span>
		<div class="min-w-0">
			<div class="text-sm font-medium">
				{isTunnel ? 'Public Access Tunnel' : 'Add a compute provider'}
			</div>
			<div class="text-xs text-muted-foreground">
				{isTunnel ? 'Connect Cloudflare to reach this install' : 'Proxmox, AWS, Azure, Hetzner…'}
			</div>
		</div>
	</div>
	<Handle type="target" position={Position.Left} class="opacity-0" isConnectable={false} />
</button>
