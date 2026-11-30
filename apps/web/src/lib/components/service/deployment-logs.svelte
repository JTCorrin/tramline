<script lang="ts">
	import { cn } from '#lib/utils.js';
	import type { LogLine } from '@tramline/contracts';

	let { deploymentId }: { deploymentId: string } = $props();

	const MAX_LINES = 2000;
	type KeyedLine = LogLine & { id: number };
	let lines = $state<KeyedLine[]>([]);
	let ready = $state(false);
	let viewport = $state<HTMLElement>();
	let follow = $state(true);

	$effect(() => {
		lines = [];
		ready = false;
		let nextId = 0;
		let pending: KeyedLine[] = [];
		let frame: number | null = null;

		const flush = () => {
			frame = null;
			if (!pending.length) return;
			const batch = pending;
			pending = [];
			const combined = [...lines, ...batch];
			lines = combined.length > MAX_LINES ? combined.slice(-MAX_LINES) : combined;
		};

		const source = new EventSource(`/api/v1/deployments/${encodeURIComponent(deploymentId)}/logs`);
		source.onmessage = (event) => {
			pending.push({ ...(JSON.parse(event.data) as LogLine), id: nextId++ });
			if (frame === null) frame = requestAnimationFrame(flush);
		};
		source.addEventListener('ready', () => {
			if (frame !== null) {
				cancelAnimationFrame(frame);
				flush();
			}
			ready = true;
		});
		return () => {
			if (frame !== null) cancelAnimationFrame(frame);
			source.close();
		};
	});

	// stick to the bottom unless the user scrolled up to read
	$effect(() => {
		void lines.length;
		if (follow && viewport) viewport.scrollTop = viewport.scrollHeight;
	});

	const time = (ts: string) => ts.slice(11, 19);
</script>

<div
	bind:this={viewport}
	onscroll={() => {
		if (!viewport) return;
		follow = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 24;
	}}
	class="max-h-80 overflow-auto rounded-md border bg-black/40 p-2 font-mono text-[11px] leading-relaxed"
	data-testid="deployment-logs"
>
	{#each lines as line (line.id)}
		<div
			class={cn(
				'flex gap-2 whitespace-pre-wrap',
				line.stream === 'stderr' && 'text-red-300',
				line.stream === 'system' && 'text-sky-300',
				line.stream === 'build' && 'text-muted-foreground'
			)}
		>
			<span class="shrink-0 text-muted-foreground select-none">{time(line.ts)}</span>
			<span class="break-all">{line.line}</span>
		</div>
	{:else}
		<div class="text-muted-foreground">{ready ? 'No logs yet.' : 'Connecting…'}</div>
	{/each}
</div>
