<script lang="ts">
	import { cn } from '#lib/utils.js';
	import CloudIcon from '@lucide/svelte/icons/cloud';
	import CpuIcon from '@lucide/svelte/icons/cpu';
	import GlobeLockIcon from '@lucide/svelte/icons/globe-lock';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import ServerIcon from '@lucide/svelte/icons/server';
	import TerminalIcon from '@lucide/svelte/icons/terminal';
	import WaypointsIcon from '@lucide/svelte/icons/waypoints';

	let {
		kind,
		class: className
	}: {
		kind: string;
		class?: string;
	} = $props();

	const ACCENTS: Record<string, string> = {
		'control-plane': 'text-foreground border-foreground/20 bg-foreground/5',
		tunnel: 'text-orange-400 border-orange-500/30 bg-orange-500/10',
		proxmox: 'text-amber-400 border-amber-500/30 bg-amber-500/10',
		aws: 'text-orange-400 border-orange-500/30 bg-orange-500/10',
		azure: 'text-sky-400 border-sky-500/30 bg-sky-500/10',
		gcp: 'text-blue-400 border-blue-500/30 bg-blue-500/10',
		hetzner: 'text-red-400 border-red-500/30 bg-red-500/10',
		lambda: 'text-violet-400 border-violet-500/30 bg-violet-500/10',
		pool: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10',
		manual: 'text-zinc-400 border-zinc-500/30 bg-zinc-500/10'
	};

	const Icon = $derived(
		kind === 'control-plane'
			? WaypointsIcon
			: kind === 'tunnel'
				? GlobeLockIcon
				: kind === 'pool'
					? LayersIcon
					: kind === 'proxmox'
						? ServerIcon
						: kind === 'lambda'
							? CpuIcon
							: kind === 'manual'
								? TerminalIcon
								: CloudIcon
	);
</script>

<span
	class={cn(
		'flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted',
		ACCENTS[kind],
		className
	)}
>
	<Icon class="size-4" />
</span>
