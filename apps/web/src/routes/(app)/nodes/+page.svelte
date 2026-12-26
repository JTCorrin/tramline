<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { api } from '#lib/api.js';
	import type { GuideHandlers } from '#lib/components/guides/guide-node.svelte';
	import GuidePicker from '#lib/components/guides/guide-picker.svelte';
	import AlertList from '#lib/components/metrics/alert-list.svelte';
	import AddNode from '#lib/components/nodes/add-node.svelte';
	import {
		loadSavedPositions,
		loadViewMode,
		nodeIdFromSelection,
		savePositions,
		saveViewMode,
		type Selection
	} from '#lib/components/nodes/canvas/graph.js';
	import NodesCanvas from '#lib/components/nodes/canvas/nodes-canvas.svelte';
	import NodesCommandPalette from '#lib/components/nodes/canvas/nodes-command-palette.svelte';
	import ComparePrices from '#lib/components/nodes/compare-prices.svelte';
	import ComputeAccounts from '#lib/components/nodes/compute-accounts.svelte';
	import CreatePoolDialog from '#lib/components/nodes/dialogs/create-pool-dialog.svelte';
	import ProviderDialog from '#lib/components/nodes/dialogs/provider-dialog.svelte';
	import ProvisionMachineDialog from '#lib/components/nodes/dialogs/provision-machine-dialog.svelte';
	import TunnelSetupDialog from '#lib/components/nodes/dialogs/tunnel-setup-dialog.svelte';
	import NodeInspector from '#lib/components/nodes/inspector/node-inspector.svelte';
	import InstallAdmins from '#lib/components/nodes/install-admins.svelte';
	import NodeCard from '#lib/components/nodes/node-card.svelte';
	import MoveServicesDialog from '#lib/components/nodes/dialogs/move-services-dialog.svelte';
	import NodePools from '#lib/components/nodes/node-pools.svelte';
	import PublicAccessCard from '#lib/components/nodes/public-access.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Sheet from '#lib/components/ui/sheet/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import { startPolling } from '#lib/poll.js';
	import { cn } from '#lib/utils.js';
	import AlertTriangleIcon from '@lucide/svelte/icons/alert-triangle';
	import CalculatorIcon from '@lucide/svelte/icons/calculator';
	import LayoutGridIcon from '@lucide/svelte/icons/layout-grid';
	import ListIcon from '@lucide/svelte/icons/list';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import WorkflowIcon from '@lucide/svelte/icons/workflow';
	import type {
		AdapterAccount,
		Alert,
		GuideAction,
		NodesGuide,
		NodeSummary,
		Position,
		UpdateNodesGuide
	} from '@tramline/contracts';
	import { SvelteFlowProvider } from '@xyflow/svelte';
	import { tick, untrack } from 'svelte';
	import { toast } from 'svelte-sonner';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	let nodes = $derived<NodeSummary[]>(data.nodes);
	let computeAccounts = $derived(data.accounts);
	let provisioning = $derived(data.provisioning);
	let publicAccess = $derived(data.access);
	let nodePools = $derived(data.pools);
	let admins = $derived(data.admins);
	let guides = $derived<NodesGuide[]>(data.guides);
	let alerts = $state<Alert[]>([]);

	let viewMode = $state<'canvas' | 'list'>(loadViewMode());
	let selection = $state<Selection | null>(null);
	let savedPositions = $state<Record<string, Position>>(loadSavedPositions());
	let tunnelGateBypassed = $state(false);

	let canvas = $state<ReturnType<typeof NodesCanvas>>();
	let paletteOpen = $state(false);
	let tunnelDialogOpen = $state(false);
	let providerDialogOpen = $state(false);
	let providerInitialAdapter = $state<string | null>(null);
	let editingAccount = $state<AdapterAccount | null>(null);
	let provisionDialogOpen = $state(false);
	let provisionInitialSource = $state<string>('manual');
	let poolDialogOpen = $state(false);
	let poolInitialAccount = $state<string | null>(null);
	let compareOpen = $state(false);
	let alertsOpen = $state(false);
	let guidesOpen = $state(false);

	const selectedId = $derived(nodeIdFromSelection(selection));
	const onlineCount = $derived(nodes.filter((n) => n.status === 'online').length);

	function setViewMode(mode: 'canvas' | 'list') {
		viewMode = mode;
		saveViewMode(mode);
	}

	$effect(() => {
		void loadAlerts();
		return startPolling(refresh, 5_000);
	});

	async function refresh() {
		try {
			nodes = await api().nodes.getAll();
			if (data.canManage && provisioning.length) {
				const prevCount = provisioning.length;
				provisioning = await api().adapters.provisioning();
				if (provisioning.length !== prevCount) {
					computeAccounts = await api().adapters.accounts();
				}
			}
			if (data.canManage && nodePools.some((p) => p.provisioning || p.removing || p.nodes.length)) {
				nodePools = await api().pools.getAll();
			}
			if (data.canManage && publicAccess?.tunnel && publicAccess.tunnel.status !== 'healthy') {
				publicAccess = await api().publicAccess.get();
			}
			if (guides.some((guide) => guide.steps.some((step) => !step.done))) await loadGuides();
			await loadAlerts();
		} catch {
			// keep showing the last snapshot
		}
	}

	async function loadGuides() {
		guides = await api().nodesGuides.getAll();
	}

	/** Shows a guide, once the canvas (and any panel that's opening) has been drawn. */
	async function revealGuide(guideId: string) {
		setViewMode('canvas');
		await tick();
		requestAnimationFrame(() => canvas?.reveal(guideId));
	}

	async function addGuide(guide: string) {
		try {
			const added = await api().nodesGuides.add({
				guide,
				nodeId: selection?.kind === 'machine' ? selection.id : undefined
			});
			await loadGuides();
			await revealGuide(added.id);
		} catch (error) {
			reportError(error);
		}
	}

	async function updateGuide(guideId: string, patch: UpdateNodesGuide) {
		try {
			const updated = await api().nodesGuides.update(guideId, patch);
			guides = guides.map((guide) => (guide.id === guideId ? updated : guide));
		} catch (error) {
			reportError(error);
		}
	}

	/** What a step's button opens. */
	function openForGuide(guideId: string, action: Extract<GuideAction, { type: 'infra' }>) {
		const machine = guides.find((guide) => guide.id === guideId)?.machine?.id;
		switch (action.open) {
			case 'add':
				paletteOpen = true;
				break;
			case 'tunnel':
				if (publicAccess?.tunnel) selection = { kind: 'tunnel' };
				else tunnelDialogOpen = true;
				break;
			case 'provider':
				openAddProvider(action.adapter);
				break;
			case 'machine': {
				if (action.adapter === 'manual') return openProvisionMachine('manual');
				const account = computeAccounts.find((a) => a.adapter === action.adapter);
				// there's no account to make it with yet, so that comes first
				if (account) openProvisionMachine(account.id);
				else openAddProvider(action.adapter);
				break;
			}
			case 'pool':
				openCreatePool();
				break;
			case 'drain':
				if (machine) openMoveDialog(machine, 'drain');
				break;
			case 'inspect':
				if (machine) selection = { kind: 'machine', id: machine };
				break;
		}
		if (selection) void revealGuide(guideId);
	}

	const guideHandlers: GuideHandlers = {
		onaction(guideId, action) {
			if (action.type === 'infra') openForGuide(guideId, action);
		},
		onchoose: (guideId, nodeId) => void updateGuide(guideId, { nodeId }),
		ontick: (guideId, step) => void updateGuide(guideId, { step }),
		async onremove(guideId) {
			try {
				await api().nodesGuides.remove(guideId);
				guides = guides.filter((guide) => guide.id !== guideId);
			} catch (error) {
				reportError(error);
			}
		}
	};

	// opened from a docs page or a project, which put the guide here
	$effect(() => {
		const guide = untrack(() => page.url.searchParams.get('guide'));
		if (!guide) return;
		void goto(resolve('/(app)/nodes'), { replace: true, shallow: true });
		// after the canvas has fitted itself to the window
		const timer = setTimeout(() => revealGuide(guide), 300);
		return () => clearTimeout(timer);
	});

	async function loadAlerts() {
		alerts = (
			await api()
				.metrics.alerts()
				.catch(() => alerts)
		).filter((a) => a.nodeId);
	}

	function openAddProvider(adapterId?: string) {
		editingAccount = null;
		providerInitialAdapter = adapterId ?? null;
		providerDialogOpen = true;
	}

	function openEditAccount(account: AdapterAccount) {
		editingAccount = account;
		providerInitialAdapter = null;
		providerDialogOpen = true;
	}

	function openProvisionMachine(source?: string | 'manual') {
		provisionInitialSource = source ?? computeAccounts[0]?.id ?? 'manual';
		provisionDialogOpen = true;
	}

	function openCreatePool(accountId?: string) {
		poolInitialAccount = accountId ?? computeAccounts[0]?.id ?? null;
		poolDialogOpen = true;
	}

	async function testAccount(accountId: string) {
		const account = computeAccounts.find((a) => a.id === accountId);
		if (!account) return;
		try {
			await api().adapters.test(account.id);
			toast.success(`${account.name}: connected`);
		} catch (error) {
			reportError(error);
		}
	}

	async function removeAccount(accountId: string) {
		const account = computeAccounts.find((a) => a.id === accountId);
		if (!account) return;
		if (
			!(await confirmAction({
				title: `Remove ${account.name}?`,
				description: 'Its credentials are deleted.',
				confirmLabel: 'Remove',
				destructive: true
			}))
		)
			return;
		try {
			await api().adapters.removeAccount(account.id);
			computeAccounts = computeAccounts.filter((a) => a.id !== account.id);
			if (selection?.kind === 'provider' && selection.id === account.id) selection = null;
		} catch (error) {
			reportError(error);
		}
	}

	async function removeTunnel() {
		const host = publicAccess?.tunnel?.hostname;
		if (
			!(await confirmAction({
				title: 'Remove the tunnel?',
				description: `${host} stops working, nodes that joined through it lose their connection, and services published through it are unpublished.`,
				confirmLabel: 'Remove tunnel',
				destructive: true
			}))
		)
			return;
		try {
			try {
				await api().publicAccess.removeTunnel();
			} catch (error) {
				reportError(error);
				if (
					!(await confirmAction({
						title: 'Forget the tunnel anyway?',
						description:
							'Cloudflare couldn’t remove it. You’d delete it and its DNS record in Cloudflare yourself.',
						confirmLabel: 'Forget tunnel',
						destructive: true
					}))
				)
					return;
				await api().publicAccess.removeTunnel({ force: true });
			}
			publicAccess = await api().publicAccess.get();
			if (selection?.kind === 'tunnel') selection = null;
			toast.success('Removed the tunnel');
		} catch (error) {
			reportError(error);
		}
	}

	async function cordonNode(nodeId: string, cordoned: boolean) {
		try {
			await api().nodes.update(nodeId, { cordoned });
			await refresh();
		} catch (error) {
			reportError(error);
		}
	}

	/** The move dialog: which node, and whether it drains it or moves services off it. */
	let moveDialog = $state<{ node: NodeSummary; mode: 'move' | 'drain' } | null>(null);

	function openMoveDialog(nodeId: string, mode: 'move' | 'drain') {
		const target = nodes.find((n) => n.id === nodeId);
		if (target) moveDialog = { node: target, mode };
	}

	async function removeNode(nodeId: string) {
		const target = nodes.find((n) => n.id === nodeId);
		if (!target) return;
		const machine = target.account ? ` Its machine on ${target.account.name} is destroyed.` : '';
		if (
			!(await confirmAction({
				title: `Remove ${target.name}?`,
				description: `Its agent stops being able to connect.${machine}`,
				confirmLabel: 'Remove',
				destructive: true
			}))
		)
			return;
		try {
			await api().nodes.remove(nodeId);
			if (selection?.kind === 'machine' && selection.id === nodeId) selection = null;
			toast.success(`Removed ${target.name}`);
			await refresh();
			if (data.canManage) computeAccounts = await api().adapters.accounts();
		} catch (error) {
			reportError(error);
		}
	}

	async function destroyProvisioning(pendingId: string) {
		const pending = provisioning.find((p) => p.id === pendingId);
		if (!pending) return;
		if (
			!(await confirmAction({
				title: `Destroy ${pending.name}?`,
				description: `Its machine on ${pending.account.name} will be destroyed.`,
				confirmLabel: 'Destroy',
				destructive: true
			}))
		)
			return;
		try {
			await api().adapters.cancel(pending.id);
			provisioning = provisioning.filter((p) => p.id !== pending.id);
			if (selection?.kind === 'provisioning' && selection.id === pending.id) selection = null;
			computeAccounts = await api().adapters.accounts();
		} catch (error) {
			reportError(error);
		}
	}

	function handleMove(moves: { id: string; position: Position }[]) {
		const next = { ...savedPositions };
		for (const move of moves) {
			next[move.id] = move.position;
		}
		savedPositions = next;
		savePositions(next);
	}

	function autoArrange() {
		savedPositions = {};
		savePositions({});
		setTimeout(() => canvas?.fit(), 30);
	}

	async function refreshProvisioningAndAccounts() {
		try {
			const [list, accts] = await Promise.all([
				api().adapters.provisioning(),
				api().adapters.accounts()
			]);
			provisioning = list;
			computeAccounts = accts;
		} catch (error) {
			reportError(error);
		}
	}

	const canvasActions = {
		openAddPalette: () => (paletteOpen = true),
		openGuides: () => (guidesOpen = true),
		openTunnelSetup: () => (tunnelDialogOpen = true),
		openAddProvider,
		openProvisionMachine,
		openCreatePool,
		testAccount,
		removeAccount,
		removeTunnel,
		cordonNode,
		drainNode: (nodeId: string) => openMoveDialog(nodeId, 'drain'),
		moveServices: (nodeId: string) => openMoveDialog(nodeId, 'move'),
		removeNode,
		destroyProvisioning
	};
</script>

<svelte:head><title>Nodes · Tramline</title></svelte:head>

<SvelteFlowProvider>
	<div class="flex flex-1 flex-col">
		<div class="flex h-12 shrink-0 items-center gap-2 border-b px-4">
			<div class="flex items-center gap-2.5">
				<h1 class="text-sm font-semibold tracking-tight">Nodes</h1>
				{#if nodes.length}
					<span
						class="inline-flex items-center gap-1.5 rounded-full border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground"
						data-testid="nodes-health-summary"
					>
						<span
							class={cn('size-1.5 rounded-full', onlineCount > 0 ? 'bg-emerald-400' : 'bg-red-500')}
						></span>
						{onlineCount}/{nodes.length} online
					</span>
				{/if}
				{#if alerts.length}
					<Button
						size="sm"
						variant="ghost"
						class="h-7 gap-1.5 px-2 text-xs text-amber-500 hover:text-amber-400"
						onclick={() => (alertsOpen = true)}
						data-testid="nodes-alerts-button"
					>
						<AlertTriangleIcon class="size-3.5" />
						{alerts.length} alert{alerts.length === 1 ? '' : 's'}
					</Button>
				{/if}
			</div>

			<div class="ml-auto flex items-center gap-2">
				{#if data.canManage && computeAccounts.length}
					<Button
						variant="ghost"
						size="sm"
						onclick={() => (compareOpen = true)}
						data-testid="compare-prices-button"
					>
						<CalculatorIcon class="size-4" />
						<span class="hidden sm:inline">Compare prices</span>
					</Button>
				{/if}

				{#if viewMode === 'canvas'}
					<Button
						variant="ghost"
						size="sm"
						title="Reset node positions to automatic layout"
						onclick={autoArrange}
						data-testid="auto-arrange-button"
					>
						<LayoutGridIcon class="size-4" />
						<span class="hidden md:inline">Auto-arrange</span>
					</Button>
				{/if}

				<div
					class="inline-flex items-center rounded-md border bg-muted/40 p-0.5"
					role="group"
					aria-label="View mode"
					data-testid="nodes-view-toggle"
				>
					<button
						type="button"
						class={cn(
							'inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors',
							viewMode === 'canvas'
								? 'bg-background text-foreground shadow-xs'
								: 'text-muted-foreground hover:text-foreground'
						)}
						aria-pressed={viewMode === 'canvas'}
						onclick={() => setViewMode('canvas')}
					>
						<WorkflowIcon class="size-3.5" />
						<span class="hidden sm:inline">Canvas</span>
					</button>
					<button
						type="button"
						class={cn(
							'inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors',
							viewMode === 'list'
								? 'bg-background text-foreground shadow-xs'
								: 'text-muted-foreground hover:text-foreground'
						)}
						aria-pressed={viewMode === 'list'}
						onclick={() => setViewMode('list')}
					>
						<ListIcon class="size-3.5" />
						<span class="hidden sm:inline">List</span>
					</button>
				</div>

				{#if data.canManage}
					<Button
						variant="outline"
						size="sm"
						onclick={() => (paletteOpen = true)}
						data-testid="nodes-add-button"
					>
						<PlusIcon /> Add
						<kbd class="ml-1 font-mono text-[10px] text-muted-foreground">⌘K</kbd>
					</Button>
				{/if}
			</div>
		</div>

		{#if viewMode === 'canvas'}
			<div class="relative flex-1 overflow-hidden">
				<NodesCanvas
					bind:this={canvas}
					{nodes}
					adapters={data.adapters}
					accounts={computeAccounts}
					{provisioning}
					pools={nodePools}
					access={publicAccess}
					{alerts}
					{guides}
					{guideHandlers}
					adminCount={admins.length}
					canManage={data.canManage}
					origin={page.url.origin}
					{selectedId}
					{tunnelGateBypassed}
					{savedPositions}
					actions={canvasActions}
					onselect={(next) => (selection = next)}
					onmove={handleMove}
				/>

				{#if data.awaitingSetup}
					<div class="pointer-events-none absolute inset-x-0 top-4 z-10 flex justify-center px-4">
						<div class="pointer-events-auto w-full max-w-lg shadow-xl">
							<InstallAdmins awaitingSetup={true} canManage={false} bind:admins />
						</div>
					</div>
				{/if}

				{#if selection}
					{#key selectedId}
						<NodeInspector
							{selection}
							{nodes}
							adapters={data.adapters}
							accounts={computeAccounts}
							{provisioning}
							pools={nodePools}
							access={publicAccess}
							{alerts}
							bind:admins
							canManage={data.canManage}
							onclose={() => (selection = null)}
							onselect={(next) => (selection = next)}
							onsetupTunnel={() => (tunnelDialogOpen = true)}
							onaddProvider={() => (paletteOpen = true)}
							oneditAccount={openEditAccount}
							onremoveAccount={(acct) => void removeAccount(acct.id)}
							onremoveTunnel={removeTunnel}
							onprovisionMachine={(accountId) => openProvisionMachine(accountId)}
							oncreatePool={(accountId) => openCreatePool(accountId)}
							ondestroyProvisioning={(p) => void destroyProvisioning(p.id)}
							onrefresh={refresh}
							onnodeUpdated={(updated) =>
								(nodes = nodes.map((n) => (n.id === updated.id ? updated : n)))}
							onaccessUpdated={(updated) => (publicAccess = updated)}
							onpoolUpdated={(updated) =>
								(nodePools = nodePools.map((p) => (p.id === updated.id ? updated : p)))}
							onpoolRemoved={(poolId, remaining) => {
								nodePools = remaining
									? nodePools.map((p) => (p.id === poolId ? remaining : p))
									: nodePools.filter((p) => p.id !== poolId);
								if (!remaining && selection?.kind === 'pool' && selection.id === poolId) {
									selection = null;
								}
							}}
						/>
					{/key}
				{/if}
			</div>
		{:else}
			<main class="mx-auto w-full max-w-3xl space-y-6 p-6" data-testid="nodes-list-view">
				<div>
					<h2 class="text-xl font-semibold tracking-tight">Nodes</h2>
					<p class="text-sm text-muted-foreground">
						The machines your services run on. They're shared by every organization on this install.
					</p>
				</div>

				{#if data.awaitingSetup}
					<InstallAdmins awaitingSetup={true} canManage={false} bind:admins />
				{/if}

				{#if data.canManage}
					<AddNode accounts={computeAccounts} bind:provisioning access={publicAccess} />
					<ComparePrices
						accounts={computeAccounts}
						oncreated={() => void refreshProvisioningAndAccounts()}
					/>
					<NodePools accounts={computeAccounts} bind:pools={nodePools} />
					<ComputeAccounts adapters={data.adapters} bind:accounts={computeAccounts} />
					{#if publicAccess}
						<PublicAccessCard bind:access={publicAccess} {nodes} />
					{/if}
					<InstallAdmins awaitingSetup={false} canManage={true} bind:admins />
				{/if}

				<AlertList {alerts} />

				<ul class="space-y-3" data-testid="node-list">
					{#each nodes as node (node.id)}
						<NodeCard
							{node}
							canManage={data.canManage}
							{publicAccess}
							onrefresh={refresh}
							onupdated={(updated) =>
								(nodes = nodes.map((n) => (n.id === updated.id ? updated : n)))}
						/>
					{/each}
				</ul>
			</main>
		{/if}
	</div>
</SvelteFlowProvider>

{#if moveDialog}
	<MoveServicesDialog
		bind:open={() => moveDialog !== null, (value) => !value && (moveDialog = null)}
		node={moveDialog.node}
		mode={moveDialog.mode}
		ondone={refresh}
	/>
{/if}

<NodesCommandPalette
	bind:open={paletteOpen}
	canManage={data.canManage}
	access={publicAccess}
	adapters={data.adapters}
	accounts={computeAccounts}
	{nodes}
	pools={nodePools}
	{tunnelGateBypassed}
	onbypass={() => (tunnelGateBypassed = true)}
	onsetupTunnel={() => (tunnelDialogOpen = true)}
	onaddProvider={openAddProvider}
	onprovisionMachine={openProvisionMachine}
	oncreatePool={() => openCreatePool()}
	oncomparePrices={() => (compareOpen = true)}
	onautoArrange={autoArrange}
	onguide={(guide) => {
		if (guide) void addGuide(guide);
		else guidesOpen = true;
	}}
	onselect={(next) => {
		setViewMode('canvas');
		selection = next;
	}}
/>

<GuidePicker
	bind:open={guidesOpen}
	environmentId={null}
	placed={guides.map((guide) => guide.guide)}
	onpick={(guide) => addGuide(guide.id)}
/>

<TunnelSetupDialog
	bind:open={tunnelDialogOpen}
	{nodes}
	oncreated={(updated) => {
		publicAccess = updated;
		setTimeout(() => canvas?.fit(), 50);
	}}
/>

<ProviderDialog
	bind:open={providerDialogOpen}
	adapters={data.adapters}
	initialAdapterId={providerInitialAdapter}
	editing={editingAccount}
	onsaved={(saved, created) => {
		if (created) {
			computeAccounts = [...computeAccounts, saved];
			setTimeout(() => canvas?.fit(), 50);
		} else {
			computeAccounts = computeAccounts.map((a) => (a.id === saved.id ? saved : a));
		}
		void refresh();
	}}
	onguide={(adapterId) => {
		const id = `provider-${adapterId}`;
		return guides.some((guide) => guide.guide === id) ? null : () => void addGuide(id);
	}}
/>

<ProvisionMachineDialog
	bind:open={provisionDialogOpen}
	accounts={computeAccounts}
	initialSource={provisionInitialSource}
	access={publicAccess}
	onprovisioned={() => {
		void refreshProvisioningAndAccounts();
		setTimeout(() => canvas?.fit(), 50);
	}}
/>

<CreatePoolDialog
	bind:open={poolDialogOpen}
	accounts={computeAccounts}
	initialAccountId={poolInitialAccount}
	oncreated={(pool) => {
		nodePools = [...nodePools, pool];
		setTimeout(() => canvas?.fit(), 50);
	}}
/>

<Sheet.Root bind:open={compareOpen}>
	<Sheet.Content class="w-full overflow-y-auto sm:max-w-3xl">
		<Sheet.Header>
			<Sheet.Title>Compare prices</Sheet.Title>
			<Sheet.Description>
				See where a workload fits across existing nodes and your compute accounts.
			</Sheet.Description>
		</Sheet.Header>
		<div class="px-4 pb-6">
			<ComparePrices
				accounts={computeAccounts}
				oncreated={() => {
					void refreshProvisioningAndAccounts();
					compareOpen = false;
				}}
			/>
		</div>
	</Sheet.Content>
</Sheet.Root>

<Sheet.Root bind:open={alertsOpen}>
	<Sheet.Content class="w-full overflow-y-auto sm:max-w-lg">
		<Sheet.Header>
			<Sheet.Title class="flex items-center gap-2">
				Node alerts <Badge variant="secondary">{alerts.length}</Badge>
			</Sheet.Title>
		</Sheet.Header>
		<div class="px-4 pb-6">
			<AlertList {alerts} />
		</div>
	</Sheet.Content>
</Sheet.Root>
