<script lang="ts">
	import { resolve } from '$app/paths';
	import { api } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Command from '#lib/components/ui/command/index.js';
	import { reportError } from '#lib/forms.js';
	import { searchGuides } from '#lib/guides/search.js';
	import BookOpenIcon from '@lucide/svelte/icons/book-open';
	import ListChecksIcon from '@lucide/svelte/icons/list-checks';
	import { GUIDE_TOPICS, type DocsHit, type GuideSummary } from '@tramline/contracts';

	/**
	 * Finds a guide by asking what someone wants to do. It never lists them all:
	 * a few that fit the canvas, one topic's, or what matches a search.
	 */
	let {
		open = $bindable(false),
		environmentId,
		placed,
		onpick
	}: {
		open?: boolean;
		/** The project's canvas it's for; null for the Nodes canvas. */
		environmentId: string | null;
		/** Guides already on the canvas; picking one goes to it. */
		placed: string[];
		onpick: (guide: GuideSummary) => void;
	} = $props();

	let guides = $state<GuideSummary[]>([]);
	let query = $state('');
	let topic = $state<GuideSummary['topic'] | null>(null);
	let hits = $state<DocsHit[]>([]);

	$effect(() => {
		if (!open) return;
		query = '';
		topic = null;
		const client = api();
		(environmentId ? client.guides.list(environmentId) : client.nodesGuides.list()).then(
			(list) => (guides = list),
			reportError
		);
	});

	// the docs answer what no guide does
	$effect(() => {
		const q = query.trim();
		if (q.length < 2) {
			hits = [];
			return;
		}
		let current = true;
		const timer = setTimeout(() => {
			api()
				.docs.search(q)
				.then(
					(found) => {
						if (current) hits = found.slice(0, 4);
					},
					() => {}
				);
		}, 200);
		return () => {
			current = false;
			clearTimeout(timer);
		};
	});

	const canvas = $derived(environmentId ? 'project' : 'nodes');
	const topics = $derived(GUIDE_TOPICS.filter((t) => guides.some((guide) => guide.topic === t)));
	const searching = $derived(query.trim() !== '');
	const shown = $derived(
		searching
			? searchGuides(guides, query)
			: topic
				? guides.filter((guide) => guide.topic === topic)
				: guides.filter((guide) => guide.suggested && !placed.includes(guide.id)).slice(0, 3)
	);

	function pick(guide: GuideSummary) {
		open = false;
		// let the dialog finish closing before the canvas moves
		setTimeout(() => onpick(guide), 0);
	}

	function read(hit: DocsHit) {
		const page = resolve('/(app)/docs/[...slug]', { slug: hit.slug });
		window.open(hit.anchor ? `${page}#${hit.anchor}` : page, '_blank', 'noopener');
	}
</script>

<Command.Dialog
	bind:open
	title="Find a guide"
	description="Step-by-step help to put on the canvas"
	shouldFilter={false}
>
	<Command.Input placeholder="What do you want to do?" bind:value={query} />
	{#if !searching}
		<div class="flex flex-wrap gap-1.5 px-3 pt-3" role="group" aria-label="Topics">
			{#each topics as name (name)}
				<Button
					size="sm"
					variant={topic === name ? 'secondary' : 'outline'}
					class="h-7 rounded-full text-xs"
					aria-pressed={topic === name}
					onclick={() => (topic = topic === name ? null : name)}
				>
					{name}
				</Button>
			{/each}
		</div>
	{/if}
	<Command.List data-testid="guide-results">
		{#if shown.length}
			<Command.Group heading={searching ? 'Guides' : (topic ?? 'Suggested')}>
				{#each shown as guide (guide.id)}
					<Command.Item value="guide {guide.id}" onSelect={() => pick(guide)}>
						<ListChecksIcon class="text-sky-500" />
						<div class="min-w-0 flex-1">
							<div>{guide.title}</div>
							<div class="text-xs text-muted-foreground">{guide.summary}</div>
						</div>
						{#if placed.includes(guide.id)}
							<Badge variant="secondary">On the canvas</Badge>
						{:else if guide.canvas !== canvas}
							<Badge variant="outline">Opens in Nodes</Badge>
						{:else}
							<span class="shrink-0 text-xs text-muted-foreground">{guide.steps} steps</span>
						{/if}
					</Command.Item>
				{/each}
			</Command.Group>
		{:else if !searching}
			<p class="px-3 py-6 text-center text-sm text-muted-foreground">
				Search for a task, or choose a topic.
			</p>
		{:else if !hits.length}
			<p class="px-3 py-6 text-center text-sm text-muted-foreground">
				Nothing matches. Try fewer or different words.
			</p>
		{/if}
		{#if searching && hits.length}
			<Command.Group heading="Read in the docs">
				{#each hits as hit (`${hit.slug}#${hit.anchor}`)}
					<Command.Item value="docs {hit.slug} {hit.anchor}" onSelect={() => read(hit)}>
						<BookOpenIcon />
						<span class="truncate">
							{hit.title}
							{#if hit.heading}
								<span class="text-muted-foreground">· {hit.heading}</span>
							{/if}
						</span>
					</Command.Item>
				{/each}
			</Command.Group>
		{/if}
	</Command.List>
</Command.Dialog>
