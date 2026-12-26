<script lang="ts" module>
	import type { CanvasGuide, GuideAction, NodesGuide } from '@tramline/contracts';
	import type { Node } from '@xyflow/svelte';

	/** What the canvas does for its guides; each is told which guide by its id. */
	export interface GuideHandlers {
		onaction: (guideId: string, action: GuideAction) => void;
		/** Makes it about another service, or machine. */
		onchoose: (guideId: string, about: string) => void;
		ontick: (guideId: string, step: { id: string; ticked: boolean }) => void;
		onremove: (guideId: string) => void;
	}

	export type GuideNodeType = Node<
		{ guide: CanvasGuide | NodesGuide; handlers: GuideHandlers },
		'guide'
	>;

	/** Actions that open what the guide is about, so there has to be something. */
	const needsSubject = (action: GuideAction) =>
		action.type === 'service' ||
		(action.type === 'infra' && (action.open === 'drain' || action.open === 'inspect'));
</script>

<script lang="ts">
	import { resolve } from '$app/paths';
	import DocsLink from '#lib/components/docs/docs-link.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import type { DocsSlug } from '#lib/docs/nav.js';
	import { cn } from '#lib/utils.js';
	import CheckIcon from '@lucide/svelte/icons/check';
	import ListChecksIcon from '@lucide/svelte/icons/list-checks';
	import XIcon from '@lucide/svelte/icons/x';
	import type { NodeProps } from '@xyflow/svelte';
	import GuideText from './guide-text.svelte';

	let { data }: NodeProps<GuideNodeType> = $props();
	const guide = $derived(data.guide);
	const handlers = $derived(data.handlers);

	const done = $derived(guide.steps.filter((step) => step.done).length);
	const next = $derived(guide.steps.find((step) => !step.done)?.id ?? null);
	/** A step someone opened to read; else the next one to do is open. */
	let opened = $state<string | null>(null);
	const open = $derived(opened ?? next);

	// once the next step changes, follow it again
	let last: string | null | undefined;
	$effect.pre(() => {
		if (last !== undefined && last !== next) opened = null;
		last = next;
	});

	/** The service or machine it's about. */
	const about = $derived('machine' in guide ? guide.machine : guide.service);
	const kind = $derived('machine' in guide ? 'machine' : 'service');
	const aboutName = $derived(about?.options.find((option) => option.id === about.id)?.name);
</script>

<div
	class="w-80 rounded-xl border border-sky-500/40 bg-card text-card-foreground shadow-sm"
	data-testid="guide-node"
	role="group"
	aria-label="Guide: {guide.title}"
>
	<header class="guide-handle cursor-grab px-4 pt-3 active:cursor-grabbing">
		<div class="flex items-start gap-2">
			<ListChecksIcon class="mt-0.5 size-4 shrink-0 text-sky-500" />
			<h3 class="min-w-0 flex-1 text-sm font-medium">{guide.title}</h3>
			<Button
				variant="ghost"
				size="icon-sm"
				class="nodrag -mt-1.5 -mr-2 text-muted-foreground"
				aria-label="Remove guide"
				title="Remove guide"
				onclick={() => handlers.onremove(guide.id)}
			>
				<XIcon />
			</Button>
		</div>
		<div class="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
			<div class="h-1 flex-1 overflow-hidden rounded-full bg-muted">
				<div
					class="h-full rounded-full bg-sky-500 transition-[width]"
					style:width="{(done / guide.steps.length) * 100}%"
				></div>
			</div>
			<span data-testid="guide-progress">{done} of {guide.steps.length}</span>
		</div>
	</header>

	<div class="nodrag cursor-default px-4 pt-2 pb-3 select-text">
		{#if about && about.options.length > 1}
			<div class="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
				For
				<Select.Root
					type="single"
					value={about.id ?? ''}
					onValueChange={(id) => handlers.onchoose(guide.id, id)}
				>
					<Select.Trigger
						size="sm"
						class="h-7 flex-1 text-xs"
						aria-label="The {kind} this guide is about"
					>
						{aboutName ?? `Choose a ${kind}`}
					</Select.Trigger>
					<Select.Content>
						{#each about.options as option (option.id)}
							<Select.Item value={option.id}>{option.name}</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</div>
		{:else if aboutName}
			<div class="mb-1 truncate text-xs text-muted-foreground">
				For <span class="text-foreground">{aboutName}</span>
			</div>
		{/if}

		<ol>
			{#each guide.steps as step, i (step.id)}
				{@const isOpen = step.id === open}
				<li data-testid="guide-step" data-done={step.done}>
					<button
						type="button"
						class="flex w-full items-center gap-2 py-1.5 text-left text-sm"
						aria-expanded={isOpen}
						onclick={() => (opened = isOpen ? null : step.id)}
					>
						<span
							class={cn(
								'flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px]',
								step.done && 'border-emerald-500 bg-emerald-500 text-white',
								!step.done && step.id === next && 'border-sky-500 text-sky-500'
							)}
						>
							{#if step.done}<CheckIcon class="size-3" aria-label="Done" />{:else}{i + 1}{/if}
						</span>
						<span class={cn(step.id !== open && 'text-muted-foreground')}>{step.title}</span>
					</button>
					{#if isOpen}
						<div class="pb-2 pl-7 text-xs leading-relaxed text-muted-foreground">
							<p><GuideText text={step.body} /></p>
							<div class="mt-2 flex flex-wrap items-center gap-1">
								{#if step.action && !step.done}
									{@const action = step.action}
									{#if action.type === 'docs'}
										{@const page = resolve('/(app)/docs/[...slug]', { slug: action.page })}
										<Button
											size="sm"
											variant="outline"
											class="h-7 text-xs"
											href={action.anchor ? `${page}#${action.anchor}` : page}
											target="_blank"
										>
											{action.label}
										</Button>
									{:else}
										<Button
											size="sm"
											variant="outline"
											class="h-7 text-xs"
											disabled={needsSubject(action) && !about?.id}
											onclick={() => handlers.onaction(guide.id, action)}
										>
											{action.label}
										</Button>
									{/if}
								{/if}
								{#if step.ticked || (!step.done && (step.optional || !step.automatic))}
									<Button
										size="sm"
										variant="ghost"
										class="h-7 text-xs"
										onclick={() => handlers.ontick(guide.id, { id: step.id, ticked: !step.ticked })}
									>
										{step.ticked ? 'Undo' : step.automatic ? 'Skip' : 'Mark as done'}
									</Button>
								{/if}
							</div>
						</div>
					{/if}
				</li>
			{/each}
		</ol>

		{#if next === null}
			<div
				class="mt-1 rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3 text-xs leading-relaxed"
				data-testid="guide-finished"
			>
				<div class="mb-1 text-sm font-medium">All done</div>
				<GuideText text={guide.finish} />
			</div>
		{/if}
		<DocsLink page={guide.docs as DocsSlug} class="mt-2">Read more</DocsLink>
	</div>
</div>
