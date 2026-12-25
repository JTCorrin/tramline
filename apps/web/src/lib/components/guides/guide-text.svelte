<script lang="ts">
	/** A guide's plain text, with its `**bold**` and `` `code` ``. Code is copied on click. */
	import { copyText } from '#lib/clipboard.js';

	let { text }: { text: string } = $props();

	const parts = $derived(text.split(/(\*\*.+?\*\*|`.+?`)/).filter(Boolean));
</script>

{#each parts as part, i (i)}{#if part.startsWith('**')}<strong class="font-medium text-foreground"
			>{part.slice(2, -2)}</strong
		>{:else if part.startsWith('`')}<button
			type="button"
			class="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] break-all text-foreground hover:bg-accent"
			title="Copy"
			onclick={() => copyText(part.slice(1, -1))}>{part.slice(1, -1)}</button
		>{:else}{part}{/if}{/each}
