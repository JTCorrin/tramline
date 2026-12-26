<script lang="ts">
	import '@xyflow/svelte/style.css';
	import GuideNode, {
		type GuideHandlers,
		type GuideNodeType
	} from '#lib/components/guides/guide-node.svelte';
	import { revealGuide } from '#lib/guides/reveal.js';
	import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
	import GlobeLockIcon from '@lucide/svelte/icons/globe-lock';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import ListChecksIcon from '@lucide/svelte/icons/list-checks';
	import PanelRightOpenIcon from '@lucide/svelte/icons/panel-right-open';
	import PauseCircleIcon from '@lucide/svelte/icons/pause-circle';
	import PlayCircleIcon from '@lucide/svelte/icons/play-circle';
	import PlugZapIcon from '@lucide/svelte/icons/plug-zap';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ServerIcon from '@lucide/svelte/icons/server';
	import TerminalIcon from '@lucide/svelte/icons/terminal';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import WindIcon from '@lucide/svelte/icons/wind';
	import ArrowRightLeftIcon from '@lucide/svelte/icons/arrow-right-left';
	import type {
		AdapterAccount,
		AdapterInfo,
		Alert,
		NodesGuide,
		NodePool,
		NodeSummary,
		Position,
		ProvisioningNode,
		PublicAccess
	} from '@tramline/contracts';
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
	import { setNodesCanvasActions, type NodesCanvasActions } from './actions';
	import ControlPlaneNode from './control-plane-node.svelte';
	import {
		buildNodesGraph,
		CONTROL_PLANE_ID,
		guideNodeId,
		guidePosition,
		isTunnelGateActive,
		selectionFromNodeId,
		TUNNEL_ID,
		type InfraFlowNode,
		type Selection
	} from './graph';
	import MachineNode from './machine-node.svelte';
	import OnboardingGhostNode from './onboarding-ghost-node.svelte';
	import PoolNode from './pool-node.svelte';
	import ProviderGroupNode from './provider-group-node.svelte';
	import ProvisioningNodeCard from './provisioning-node.svelte';
	import TunnelNode from './tunnel-node.svelte';

	let {
		nodes: infraNodes,
		adapters,
		accounts,
		provisioning,
		pools,
		access,
		alerts,
		guides,
		guideHandlers,
		adminCount,
		canManage,
		origin,
		selectedId,
		tunnelGateBypassed,
		savedPositions,
		actions,
		onselect,
		onmove
	}: {
		nodes: NodeSummary[];
		adapters: AdapterInfo[];
		accounts: AdapterAccount[];
		provisioning: ProvisioningNode[];
		pools: NodePool[];
		access: PublicAccess | null;
		alerts: Alert[];
		guides: NodesGuide[];
		guideHandlers: GuideHandlers;
		adminCount: number;
		canManage: boolean;
		origin: string;
		selectedId: string | null;
		tunnelGateBypassed: boolean;
		savedPositions: Record<string, Position>;
		actions: NodesCanvasActions;
		onselect: (selection: Selection | null) => void;
		onmove: (moves: { id: string; position: Position }[]) => void;
	} = $props();

	setNodesCanvasActions({
		openAddPalette: () => actions.openAddPalette(),
		openGuides: () => actions.openGuides(),
		openTunnelSetup: () => actions.openTunnelSetup(),
		openAddProvider: (id) => actions.openAddProvider(id),
		openProvisionMachine: (id) => actions.openProvisionMachine(id),
		openCreatePool: (id) => actions.openCreatePool(id),
		testAccount: (id) => actions.testAccount(id),
		removeAccount: (id) => actions.removeAccount(id),
		removeTunnel: () => actions.removeTunnel(),
		cordonNode: (id, cordoned) => actions.cordonNode(id, cordoned),
		drainNode: (id) => actions.drainNode(id),
		moveServices: (id) => actions.moveServices(id),
		removeNode: (id) => actions.removeNode(id),
		destroyProvisioning: (id) => actions.destroyProvisioning(id)
	});

	const flow = useSvelteFlow();
	const nodeTypes = {
		controlPlane: ControlPlaneNode,
		tunnel: TunnelNode,
		providerGroup: ProviderGroupNode,
		pool: PoolNode,
		machine: MachineNode,
		provisioning: ProvisioningNodeCard,
		ghost: OnboardingGhostNode,
		guide: GuideNode
	};

	let flowNodes = $state.raw<(InfraFlowNode | GuideNodeType)[]>([]);
	let flowEdges = $state.raw<Edge[]>([]);

	$effect(() => {
		const built = buildNodesGraph({
			nodes: infraNodes,
			adapters,
			accounts,
			provisioning,
			pools,
			access,
			alerts,
			adminCount,
			canManage,
			origin,
			selectedId,
			tunnelGateBypassed,
			savedPositions
		});
		flowNodes = [
			...built.nodes,
			...guides.map((guide, i) => ({
				id: guideNodeId(guide.id),
				type: 'guide' as const,
				position: savedPositions[guideNodeId(guide.id)] ?? guidePosition(i, savedPositions),
				data: { guide, handlers: guideHandlers },
				// dragged by its header, so its text can be selected and its buttons pressed
				dragHandle: '.guide-handle'
			}))
		];
		flowEdges = built.edges;
	});

	let menuNodeId = $state<string | null>(null);
	const menuSelection = $derived(menuNodeId ? selectionFromNodeId(menuNodeId) : null);
	const menuMachine = $derived(
		menuSelection?.kind === 'machine'
			? (infraNodes.find((n) => n.id === menuSelection.id) ?? null)
			: null
	);
	const menuAccount = $derived(
		menuSelection?.kind === 'provider'
			? (accounts.find((a) => a.id === menuSelection.id) ?? null)
			: null
	);
	const menuPending = $derived(
		menuSelection?.kind === 'provisioning'
			? (provisioning.find((p) => p.id === menuSelection.id) ?? null)
			: null
	);
	const menuGuide = $derived(guides.find((g) => guideNodeId(g.id) === menuNodeId) ?? null);
	const connectable = $derived(adapters.filter((a) => a.id !== 'manual'));
	const gateActive = $derived(isTunnelGateActive(access, tunnelGateBypassed));

	/** Moves the canvas until a guide is readable and in sight, beside the inspector if that's open. */
	export function reveal(guideId: string) {
		const inspector = document.querySelector('[data-testid="node-inspector"]');
		revealGuide(flow, guideNodeId(guideId), inspector);
	}

	export function fit() {
		void flow.fitView({ maxZoom: 1, padding: '10%', duration: 220 });
	}
</script>

<ContextMenu.Root>
	<ContextMenu.Trigger class="absolute inset-0">
		<SvelteFlow
			bind:nodes={flowNodes}
			bind:edges={flowEdges}
			{nodeTypes}
			forceColorMode={mode.current ?? 'dark'}
			fitView
			fitViewOptions={{ maxZoom: 1, padding: '10%' }}
			minZoom={0.2}
			deleteKey={null}
			nodesConnectable={false}
			onnodeclick={({ node }) => {
				const sel = selectionFromNodeId(node.id);
				if (sel) onselect(sel);
			}}
			onpaneclick={() => onselect(null)}
			onnodecontextmenu={({ node }) => (menuNodeId = node.id)}
			onpanecontextmenu={() => (menuNodeId = null)}
			onnodedragstop={({ nodes: moved }) =>
				onmove(
					moved
						.filter((n) => !n.id.startsWith('ghost:'))
						.map((node) => ({ id: node.id, position: node.position }))
				)}
		>
			<Background variant={BackgroundVariant.Dots} gap={20} />
			<Controls showLock={false} />
			<MiniMap pannable zoomable class="hidden md:block" />
		</SvelteFlow>
	</ContextMenu.Trigger>

	<ContextMenu.Content class="w-60">
		{#if menuNodeId === CONTROL_PLANE_ID}
			<ContextMenu.Item onSelect={() => onselect({ kind: 'controlPlane' })}>
				<PanelRightOpenIcon /> Open control plane
			</ContextMenu.Item>
			{#if canManage && !access?.tunnel}
				<ContextMenu.Separator />
				<ContextMenu.Item onSelect={() => actions.openTunnelSetup()}>
					<GlobeLockIcon /> Add Public Access Tunnel
				</ContextMenu.Item>
			{/if}
		{:else if menuNodeId === TUNNEL_ID}
			<ContextMenu.Item onSelect={() => onselect({ kind: 'tunnel' })}>
				<PanelRightOpenIcon /> Tunnel settings
			</ContextMenu.Item>
			{#if canManage}
				<ContextMenu.Item onSelect={() => actions.openAddPalette()}>
					<PlusIcon /> Add provider or machine…
				</ContextMenu.Item>
				<ContextMenu.Separator />
				<ContextMenu.Item variant="destructive" onSelect={() => actions.removeTunnel()}>
					<TrashIcon /> Remove tunnel
				</ContextMenu.Item>
			{/if}
		{:else if menuAccount}
			{@const acct = menuAccount}
			<ContextMenu.Item onSelect={() => onselect({ kind: 'provider', id: acct.id })}>
				<PanelRightOpenIcon /> Open {acct.name}
			</ContextMenu.Item>
			{#if canManage}
				<ContextMenu.Item onSelect={() => actions.openProvisionMachine(acct.id)}>
					<ServerIcon /> Add machine
				</ContextMenu.Item>
				<ContextMenu.Item onSelect={() => actions.openCreatePool(acct.id)}>
					<LayersIcon /> New node pool
				</ContextMenu.Item>
				<ContextMenu.Item onSelect={() => actions.testAccount(acct.id)}>
					<PlugZapIcon /> Test connection
				</ContextMenu.Item>
				<ContextMenu.Separator />
				<ContextMenu.Item variant="destructive" onSelect={() => actions.removeAccount(acct.id)}>
					<TrashIcon /> Remove account
				</ContextMenu.Item>
			{/if}
		{:else if menuMachine}
			{@const machine = menuMachine}
			<ContextMenu.Item onSelect={() => onselect({ kind: 'machine', id: machine.id })}>
				<PanelRightOpenIcon /> Open {machine.name}
			</ContextMenu.Item>
			{#if canManage}
				<ContextMenu.Separator />
				{#if machine.cordoned}
					<ContextMenu.Item onSelect={() => actions.cordonNode(machine.id, false)}>
						<PlayCircleIcon /> Uncordon
					</ContextMenu.Item>
				{:else}
					<ContextMenu.Item onSelect={() => actions.cordonNode(machine.id, true)}>
						<PauseCircleIcon /> Cordon
					</ContextMenu.Item>
				{/if}
				{#if !machine.draining}
					<ContextMenu.Item onSelect={() => actions.drainNode(machine.id)}>
						<WindIcon /> Drain
					</ContextMenu.Item>
				{/if}
				<ContextMenu.Item onSelect={() => actions.moveServices(machine.id)}>
					<ArrowRightLeftIcon /> Move services
				</ContextMenu.Item>
				{#if machine.name !== 'local'}
					<ContextMenu.Separator />
					<ContextMenu.Item variant="destructive" onSelect={() => actions.removeNode(machine.id)}>
						<TrashIcon /> Remove node
					</ContextMenu.Item>
				{/if}
			{/if}
		{:else if menuGuide}
			{@const guide = menuGuide}
			<ContextMenu.Item onSelect={() => guideHandlers.onremove(guide.id)}>
				<TrashIcon /> Remove guide
			</ContextMenu.Item>
		{:else if menuPending}
			{@const pending = menuPending}
			<ContextMenu.Item onSelect={() => onselect({ kind: 'provisioning', id: pending.id })}>
				<PanelRightOpenIcon /> View provisioning status
			</ContextMenu.Item>
			{#if canManage}
				<ContextMenu.Separator />
				<ContextMenu.Item
					variant="destructive"
					onSelect={() => actions.destroyProvisioning(pending.id)}
				>
					<TrashIcon /> Destroy machine
				</ContextMenu.Item>
			{/if}
		{:else if menuSelection?.kind === 'pool'}
			{@const poolId = menuSelection.id}
			<ContextMenu.Item onSelect={() => onselect({ kind: 'pool', id: poolId })}>
				<PanelRightOpenIcon /> Open node pool
			</ContextMenu.Item>
		{:else if canManage}
			{#if gateActive}
				<ContextMenu.Label>Step 1 · Public access</ContextMenu.Label>
				<ContextMenu.Item onSelect={() => actions.openTunnelSetup()}>
					<GlobeLockIcon /> Public Access Tunnel
				</ContextMenu.Item>
			{:else}
				<ContextMenu.Label>Add to infrastructure</ContextMenu.Label>
				{#if !access?.tunnel}
					<ContextMenu.Item onSelect={() => actions.openTunnelSetup()}>
						<GlobeLockIcon /> Public Access Tunnel
					</ContextMenu.Item>
				{/if}
				{#if connectable.length}
					<ContextMenu.Sub>
						<ContextMenu.SubTrigger><PlusIcon /> Compute provider</ContextMenu.SubTrigger>
						<ContextMenu.SubContent class="w-48">
							{#each connectable as adapter (adapter.id)}
								<ContextMenu.Item onSelect={() => actions.openAddProvider(adapter.id)}>
									{adapter.name}
								</ContextMenu.Item>
							{/each}
						</ContextMenu.SubContent>
					</ContextMenu.Sub>
				{/if}
				<ContextMenu.Item onSelect={() => actions.openProvisionMachine('manual')}>
					<TerminalIcon /> Manual machine
				</ContextMenu.Item>
				{#if accounts.length}
					<ContextMenu.Item onSelect={() => actions.openProvisionMachine()}>
						<ServerIcon /> Provision machine
					</ContextMenu.Item>
					<ContextMenu.Item onSelect={() => actions.openCreatePool()}>
						<LayersIcon /> New node pool
					</ContextMenu.Item>
				{/if}
			{/if}
			<ContextMenu.Separator />
			<ContextMenu.Item onSelect={() => actions.openGuides()}>
				<ListChecksIcon /> Guide…
			</ContextMenu.Item>
		{:else}
			<ContextMenu.Label>Read-only infrastructure view</ContextMenu.Label>
		{/if}
	</ContextMenu.Content>
</ContextMenu.Root>

<style>
	:global(.tramline-edge .svelte-flow__edge-path) {
		stroke: var(--color-muted-foreground);
		stroke-width: 1.5;
		stroke-dasharray: 5 5;
	}
	:global(.tramline-edge-healthy .svelte-flow__edge-path) {
		stroke: oklch(0.765 0.177 163.223);
		stroke-width: 2;
	}
	:global(.tramline-edge-warn .svelte-flow__edge-path) {
		stroke: oklch(0.828 0.189 84.429);
		stroke-width: 1.75;
	}
	:global(.tramline-edge-error .svelte-flow__edge-path) {
		stroke: oklch(0.637 0.237 25.331);
		stroke-width: 1.75;
	}
	:global(.tramline-edge-ghost .svelte-flow__edge-path) {
		opacity: 0.45;
		stroke-dasharray: 4 6;
	}
	:global(.tramline-edge-subtle .svelte-flow__edge-path) {
		opacity: 0.55;
		stroke-dasharray: 3 4;
	}
	:global(.svelte-flow) {
		--xy-background-color: var(--color-background);
		--xy-node-border-radius: 0.75rem;
	}
	:global(.svelte-flow .svelte-flow__node-controlPlane),
	:global(.svelte-flow .svelte-flow__node-tunnel),
	:global(.svelte-flow .svelte-flow__node-providerGroup),
	:global(.svelte-flow .svelte-flow__node-pool),
	:global(.svelte-flow .svelte-flow__node-machine),
	:global(.svelte-flow .svelte-flow__node-provisioning),
	:global(.svelte-flow .svelte-flow__node-guide),
	:global(.svelte-flow .svelte-flow__node-ghost) {
		padding: 0;
		border: 0;
		background: transparent;
		box-shadow: none;
	}
</style>
