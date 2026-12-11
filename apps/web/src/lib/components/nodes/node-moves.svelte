<script lang="ts">
	import { api } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { formatBytes, timeAgo } from '#lib/format.js';
	import type { Move } from '@tramline/contracts';

	let {
		nodeId,
		moves = $bindable([]),
		limit = 5,
		refresh = 0
	}: {
		nodeId: string;
		moves?: Move[];
		limit?: number;
		/** Bumped when a move starts here, to poll again. */
		refresh?: number;
	} = $props();

	const active = (m: Move) => m.status === 'copying' || m.status === 'switching';
	const shown = $derived(moves.filter((m) => active(m) || !!m.finishedAt).slice(0, limit));

	const LABEL = {
		copying: 'Copying data',
		switching: 'Starting',
		succeeded: 'Moved',
		failed: 'Failed'
	} as const;

	// polls while anything moves, and once otherwise
	$effect(() => {
		const id = nodeId;
		void refresh;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const load = async () => {
			try {
				moves = await api().nodes.moves(id);
			} catch {
				// shown again on the next poll
			}
			if (!stopped && moves.some(active)) timer = setTimeout(load, 2000);
		};
		void load();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	});
</script>

{#if shown.length}
	<ul class="space-y-2" data-testid="node-moves">
		{#each shown as m (m.id)}
			<li class="rounded-md border p-2 text-xs">
				<div class="flex items-center gap-2">
					<span class="font-medium">{m.service}</span>
					<span class="text-muted-foreground">{m.environment} · {m.from.name} → {m.to.name}</span>
					<Badge
						variant={m.status === 'failed' ? 'destructive' : 'secondary'}
						class="ml-auto"
						data-testid="move-status">{LABEL[m.status]}</Badge
					>
				</div>
				{#if m.status === 'copying'}
					<div class="mt-2 h-1.5 overflow-hidden rounded bg-muted">
						<div
							class="h-full bg-primary transition-all"
							style:width={m.total ? `${Math.min(100, (m.bytes / m.total) * 100)}%` : '0%'}
						></div>
					</div>
					<p class="mt-1 text-muted-foreground">
						{formatBytes(m.bytes)}{m.total ? ` of ${formatBytes(m.total)}` : ''} copied; the service is
						stopped until it starts on {m.to.name}.
					</p>
				{:else if m.status === 'failed'}
					<p class="mt-1 text-muted-foreground">
						{m.error ?? 'It stopped.'} It runs on {m.from.name}, as before.
					</p>
				{:else if m.status === 'succeeded' && m.finishedAt}
					<p class="mt-1 text-muted-foreground">
						{timeAgo(m.finishedAt)}{m.kind === 'data' && m.oldCopyUntil
							? `; ${m.from.name} keeps its copy of the data until ${new Date(m.oldCopyUntil).toLocaleString()}`
							: ''}.
					</p>
				{/if}
			</li>
		{/each}
	</ul>
{/if}
