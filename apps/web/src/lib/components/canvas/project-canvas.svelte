<script lang="ts">
	import '@xyflow/svelte/dist/style.css';
	import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
	import type { Workspace } from '#lib/resources/workspace.svelte.js';
	import BoxIcon from '@lucide/svelte/icons/box';
	import ArchiveIcon from '@lucide/svelte/icons/archive';
	import DatabaseIcon from '@lucide/svelte/icons/database';
	import GitBranchIcon from '@lucide/svelte/icons/git-branch';
	import PanelRightOpenIcon from '@lucide/svelte/icons/panel-right-open';
	import SquareDashedIcon from '@lucide/svelte/icons/square-dashed';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import type { Position } from '@tramline/contracts';
	import {
		Background,
		BackgroundVariant,
		Controls,
		MiniMap,
		SvelteFlow,
		useSvelteFlow,
		type Edge
	} from '@xyflow/svelte';
	import { mode } from 'mode-watcher';
	import { Button } from '#lib/components/ui/button/index.js';
	import LayoutTemplateIcon from '@lucide/svelte/icons/layout-template';
	import { DATABASES, type AddServiceAction } from './add-service';
	import GuideNode, {
		type GuideHandlers,
		type GuideNodeType
	} from '#lib/components/guides/guide-node.svelte';
	import ListChecksIcon from '@lucide/svelte/icons/list-checks';
	import ServiceNode, { type ServiceNodeType } from './service-node.svelte';

	let {
		workspace,
		selectedId,
		onselect,
		onadd,
		ondelete,
		onmove,
		guideHandlers
	}: {
		workspace: Workspace;
		selectedId: string | null;
		onselect: (serviceId: string | null) => void;
		onadd: (action: AddServiceAction, position: Position) => void;
		ondelete: (serviceId: string) => void;
		onmove: (moves: { id: string; position: Position }[]) => void;
		guideHandlers: GuideHandlers;
	} = $props();

	const flow = useSvelteFlow();
	const nodeTypes = { service: ServiceNode, guide: GuideNode };

	let nodes = $state.raw<(ServiceNodeType | GuideNodeType)[]>([]);
	let edges = $state.raw<Edge[]>([]);

	$effect(() => {
		nodes = [
			...workspace.canvas.services.map((service) => ({
				id: service.id,
				type: 'service' as const,
				position: service.position,
				data: { service },
				selected: service.id === selectedId
			})),
			...workspace.canvas.guides.map((guide) => ({
				id: guide.id,
				type: 'guide' as const,
				position: guide.position,
				data: { guide, handlers: guideHandlers },
				// dragged by its header, so its text can be selected and its buttons pressed
				dragHandle: '.guide-handle'
			}))
		];
		edges = workspace.canvas.edges.map((edge) => ({
			...edge,
			animated: true,
			class: 'tramline-edge'
		}));
	});

	// where the context menu was opened, in canvas coordinates, and on which service (if any)
	let menuPosition: Position = { x: 0, y: 0 };
	let menuService = $state<string | null>(null);
	let menuGuide = $state<string | null>(null);

	/** Centre of the visible canvas, used when adding from the command palette. */
	export function center(): Position {
		const box = document.querySelector('.svelte-flow')?.getBoundingClientRect();
		if (!box) return { x: 0, y: 0 };
		const point = flow.screenToFlowPosition({
			x: box.x + box.width / 2,
			y: box.y + box.height / 2
		});
		return { x: point.x - 128, y: point.y - 50 };
	}

	/**
	 * Moves the canvas until a guide is readable and in sight: beside the
	 * service panel when that's open and leaves room for it.
	 */
	export function reveal(guideId: string, panelOpen: boolean) {
		const guide = workspace.canvas.guides.find((g) => g.id === guideId);
		const box = document.querySelector('.svelte-flow')?.getBoundingClientRect();
		if (!guide || !box) return;
		const size = flow.getNode(guideId)?.measured;
		const width = size?.width ?? 320;
		const height = size?.height ?? 320;
		const panel = document.querySelector('[data-testid="service-panel"]');
		const free = panelOpen ? box.width - (panel?.getBoundingClientRect().width ?? 576) : box.width;
		// on a small screen the panel covers everything; the guide is there once it's closed
		if (free < width + 16) return;
		const current = flow.getZoom();
		const zoom =
			current < 0.8 || current * width > free ? Math.min(1, free / (width + 32)) : current;
		// a tall guide is aligned to the top, so its first steps are what's seen
		const y = Math.min(height / 2, box.height / zoom / 2 - 24);
		flow.setCenter(
			guide.position.x + width / 2 + (box.width - free) / 2 / zoom,
			guide.position.y + y,
			{ zoom, duration: 300 }
		);
	}

	const add = (action: AddServiceAction) => onadd(action, menuPosition);
</script>

<ContextMenu.Root>
	<ContextMenu.Trigger
		class="absolute inset-0"
		oncontextmenu={(event) => {
			const point = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
			menuPosition = { x: point.x - 128, y: point.y - 40 };
		}}
	>
		<SvelteFlow
			bind:nodes
			bind:edges
			{nodeTypes}
			colorMode={mode.current ?? 'dark'}
			fitView
			fitViewOptions={{ maxZoom: 1, padding: 0.3 }}
			minZoom={0.2}
			deleteKey={null}
			nodesConnectable={false}
			onnodeclick={({ node }) => {
				if (node.type === 'service') onselect(node.id);
			}}
			onpaneclick={() => onselect(null)}
			onnodecontextmenu={({ node }) => {
				menuService = node.type === 'service' ? node.id : null;
				menuGuide = node.type === 'guide' ? node.id : null;
			}}
			onpanecontextmenu={() => (menuService = menuGuide = null)}
			onnodedragstop={({ nodes: moved }) =>
				onmove(moved.map((node) => ({ id: node.id, position: node.position })))}
		>
			<Background variant={BackgroundVariant.Dots} gap={20} />
			<Controls showLock={false} />
			<MiniMap pannable zoomable class="hidden md:block" />
		</SvelteFlow>
	</ContextMenu.Trigger>
	<ContextMenu.Content class="w-56">
		{#if menuService}
			{@const service = menuService}
			<ContextMenu.Item onSelect={() => onselect(service)}>
				<PanelRightOpenIcon /> Open service
			</ContextMenu.Item>
			<ContextMenu.Separator />
			<ContextMenu.Item variant="destructive" onSelect={() => ondelete(service)}>
				<TrashIcon /> Delete service
			</ContextMenu.Item>
		{:else if menuGuide}
			{@const guide = workspace.canvas.guides.find((g) => g.id === menuGuide)}
			<ContextMenu.Item onSelect={() => guide && guideHandlers.onremove(guide)}>
				<TrashIcon /> Remove guide
			</ContextMenu.Item>
		{:else}
			<ContextMenu.Label>Add to project</ContextMenu.Label>
			<ContextMenu.Item onSelect={() => add({ kind: 'repo' })}>
				<GitBranchIcon /> GitHub Repo
			</ContextMenu.Item>
			<ContextMenu.Item onSelect={() => add({ kind: 'image' })}>
				<BoxIcon /> Docker Image
			</ContextMenu.Item>
			<ContextMenu.Sub>
				<ContextMenu.SubTrigger><DatabaseIcon /> Database</ContextMenu.SubTrigger>
				<ContextMenu.SubContent class="w-44">
					{#each DATABASES as db (db.engine)}
						<ContextMenu.Item onSelect={() => add({ kind: 'database', engine: db.engine })}>
							{db.label}
						</ContextMenu.Item>
					{/each}
				</ContextMenu.SubContent>
			</ContextMenu.Sub>
			<ContextMenu.Item onSelect={() => add({ kind: 'bucket' })}>
				<ArchiveIcon /> Bucket
			</ContextMenu.Item>
			<ContextMenu.Item onSelect={() => add({ kind: 'empty' })}>
				<SquareDashedIcon /> Empty Service
			</ContextMenu.Item>
			<ContextMenu.Separator />
			<ContextMenu.Item onSelect={() => add({ kind: 'template' })}>
				<LayoutTemplateIcon /> Template…
			</ContextMenu.Item>
			<ContextMenu.Separator />
			<ContextMenu.Item onSelect={() => add({ kind: 'guide' })}>
				<ListChecksIcon /> Guide…
			</ContextMenu.Item>
		{/if}
	</ContextMenu.Content>
</ContextMenu.Root>

{#if workspace.canvas.services.length === 0 && workspace.canvas.guides.length === 0}
	<div class="pointer-events-none absolute inset-0 flex items-center justify-center">
		<div
			class="pointer-events-auto rounded-lg border bg-background/80 px-5 py-4 text-center text-sm backdrop-blur"
			data-testid="empty-canvas"
		>
			<div class="font-medium">This project is empty</div>
			<div class="text-muted-foreground">
				Right-click anywhere, or press <kbd class="rounded border px-1 font-mono text-xs">⌘K</kbd>,
				to add a service
			</div>
			<div class="mt-3 flex justify-center gap-2">
				<Button variant="outline" size="sm" onclick={() => onadd({ kind: 'template' }, center())}>
					<LayoutTemplateIcon /> Start from a template
				</Button>
				<Button variant="outline" size="sm" onclick={() => onadd({ kind: 'guide' }, center())}>
					<ListChecksIcon /> Show me how
				</Button>
			</div>
		</div>
	</div>
{/if}

<style>
	:global(.tramline-edge .svelte-flow__edge-path) {
		stroke: var(--color-muted-foreground);
		stroke-width: 1.5;
		stroke-dasharray: 5 5;
	}
	:global(.svelte-flow) {
		--xy-background-color: var(--color-background);
		--xy-node-border-radius: 0.75rem;
	}
	:global(.svelte-flow .svelte-flow__node-service),
	:global(.svelte-flow .svelte-flow__node-guide) {
		padding: 0;
		border: 0;
		background: transparent;
		box-shadow: none;
	}
</style>
