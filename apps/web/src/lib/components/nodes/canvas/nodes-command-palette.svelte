<script lang="ts">
	import { api } from '#lib/api.js';
	import * as Command from '#lib/components/ui/command/index.js';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import CalculatorIcon from '@lucide/svelte/icons/calculator';
	import GlobeLockIcon from '@lucide/svelte/icons/globe-lock';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import LayoutGridIcon from '@lucide/svelte/icons/layout-grid';
	import ListChecksIcon from '@lucide/svelte/icons/list-checks';
	import ServerIcon from '@lucide/svelte/icons/server';
	import TerminalIcon from '@lucide/svelte/icons/terminal';
	import WaypointsIcon from '@lucide/svelte/icons/waypoints';
	import type {
		AdapterAccount,
		AdapterInfo,
		GuideSummary,
		NodePool,
		NodeSummary,
		PublicAccess
	} from '@tramline/contracts';
	import { isTunnelGateActive, type Selection } from './graph';
	import ProviderIcon from './provider-icon.svelte';

	let {
		open = $bindable(false),
		canManage,
		access,
		adapters,
		accounts,
		nodes,
		pools,
		tunnelGateBypassed,
		onbypass,
		onsetupTunnel,
		onaddProvider,
		onprovisionMachine,
		oncreatePool,
		oncomparePrices,
		onautoArrange,
		onguide,
		onselect
	}: {
		open?: boolean;
		canManage: boolean;
		access: PublicAccess | null;
		adapters: AdapterInfo[];
		accounts: AdapterAccount[];
		nodes: NodeSummary[];
		pools: NodePool[];
		tunnelGateBypassed: boolean;
		onbypass: () => void;
		onsetupTunnel: () => void;
		onaddProvider: (adapterId: string) => void;
		onprovisionMachine: (accountId?: string | 'manual') => void;
		oncreatePool: () => void;
		oncomparePrices: () => void;
		onautoArrange: () => void;
		/** Opens the guide picker, or puts one guide on the canvas. */
		onguide: (guide?: string) => void;
		onselect: (selection: Selection) => void;
	} = $props();

	const connectable = $derived(adapters.filter((a) => a.id !== 'manual'));
	const remoteNodes = $derived(nodes.filter((n) => n.name !== 'local'));
	const gateActive = $derived(isTunnelGateActive(access, tunnelGateBypassed));

	// guides are found by typing, not listed: the palette is long enough
	let query = $state('');
	let guides = $state<GuideSummary[]>([]);
	$effect(() => {
		if (!open || !canManage) return;
		query = '';
		api()
			.nodesGuides.list()
			.then(
				(list) => (guides = list),
				() => {}
			);
	});

	function run(fn: () => void) {
		open = false;
		setTimeout(fn, 0);
	}
</script>

<svelte:window
	onkeydown={(event) => {
		if (event.key === 'k' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			open = !open;
		}
	}}
/>

<Command.Dialog
	bind:open
	title="Add to infrastructure"
	description="Set up public access, connect compute providers, or jump to a node"
>
	<Command.Input
		placeholder={gateActive
			? 'Set up your Public Access Tunnel first…'
			: 'Add a provider, provision a machine, jump to a node…'}
		bind:value={query}
	/>
	<Command.List>
		<Command.Empty>No results.</Command.Empty>

		{#if canManage}
			{#if gateActive}
				<Command.Group heading="Step 1 · Public Access">
					<Command.Item value="public access tunnel cloudflare" onSelect={() => run(onsetupTunnel)}>
						<GlobeLockIcon class="text-orange-400" />
						<div class="flex min-w-0 flex-1 flex-col">
							<span>Public Access Tunnel</span>
							<span class="truncate text-xs text-muted-foreground">
								Connect Cloudflare so remote providers and machines can reach this install
							</span>
						</div>
					</Command.Item>
				</Command.Group>
				<Command.Separator />
				<Command.Group heading="LAN or direct URL">
					<Command.Item value="skip tunnel lan direct url providers manual" onSelect={onbypass}>
						<ArrowRightIcon class="text-muted-foreground" />
						<span class="text-xs text-muted-foreground">
							Running on a LAN or already have a public URL? Show providers &amp; manual machines
						</span>
					</Command.Item>
				</Command.Group>
			{:else}
				{#if !access?.tunnel}
					<Command.Group heading="Public Access">
						<Command.Item
							value="public access tunnel cloudflare"
							onSelect={() => run(onsetupTunnel)}
						>
							<GlobeLockIcon class="text-orange-400" />
							<span>Public Access Tunnel</span>
							<span class="ml-auto text-xs text-muted-foreground">Cloudflare</span>
						</Command.Item>
					</Command.Group>
					<Command.Separator />
				{/if}

				{#if connectable.length}
					<Command.Group heading="Add compute provider">
						{#each connectable as adapter (adapter.id)}
							<Command.Item
								value="provider connect {adapter.name} {adapter.id}"
								onSelect={() => run(() => onaddProvider(adapter.id))}
							>
								<ProviderIcon kind={adapter.id} class="size-5 rounded [&_svg]:size-3" />
								<span>{adapter.name}</span>
								<span class="ml-auto truncate text-xs text-muted-foreground">
									{adapter.description}
								</span>
							</Command.Item>
						{/each}
					</Command.Group>
					<Command.Separator />
				{/if}

				<Command.Group heading="Add compute">
					<Command.Item
						value="manual machine join command ssh docker"
						onSelect={() => run(() => onprovisionMachine('manual'))}
					>
						<TerminalIcon />
						<span>Manual machine</span>
						<span class="ml-auto text-xs text-muted-foreground">Run a join command</span>
					</Command.Item>
					{#if accounts.length}
						<Command.Item
							value="provision create machine vm server"
							onSelect={() => run(() => onprovisionMachine())}
						>
							<ServerIcon />
							<span>Provision machine</span>
							<span class="ml-auto text-xs text-muted-foreground">On a connected provider</span>
						</Command.Item>
						<Command.Item value="new node pool autoscale" onSelect={() => run(oncreatePool)}>
							<LayersIcon />
							<span>New node pool</span>
							<span class="ml-auto text-xs text-muted-foreground">Auto-scaling machines</span>
						</Command.Item>
					{/if}
				</Command.Group>

				<Command.Separator />
				<Command.Group heading="Tools">
					{#if accounts.length}
						<Command.Item
							value="compare prices where should this run"
							onSelect={() => run(oncomparePrices)}
						>
							<CalculatorIcon /> Compare prices
						</Command.Item>
					{/if}
					<Command.Item value="auto arrange reset layout" onSelect={() => run(onautoArrange)}>
						<LayoutGridIcon /> Auto-arrange layout
					</Command.Item>
				</Command.Group>
			{/if}
		{/if}

		{#if canManage}
			<Command.Separator />
			<Command.Group heading="Step-by-step help">
				<Command.Item
					value="guide step by step help how to docs"
					onSelect={() => run(() => onguide())}
				>
					<ListChecksIcon /> Guide…
				</Command.Item>
				{#if query.trim()}
					{#each guides as guide (guide.id)}
						<Command.Item
							value="guide {guide.title}"
							keywords={guide.keywords}
							onSelect={() => run(() => onguide(guide.id))}
						>
							<ListChecksIcon />
							{guide.title}
						</Command.Item>
					{/each}
				{/if}
			</Command.Group>
		{/if}

		{#if !gateActive || !canManage}
			<Command.Separator />
			<Command.Group heading="Jump to">
				<Command.Item
					value="jump control plane local admins"
					onSelect={() => run(() => onselect({ kind: 'controlPlane' }))}
				>
					<WaypointsIcon /> Tramline Control Plane
				</Command.Item>
				{#if access?.tunnel}
					<Command.Item
						value="jump tunnel {access.tunnel.hostname}"
						onSelect={() => run(() => onselect({ kind: 'tunnel' }))}
					>
						<GlobeLockIcon /> Public Access Tunnel · {access.tunnel.hostname}
					</Command.Item>
				{/if}
				{#each accounts as account (account.id)}
					<Command.Item
						value="jump provider account {account.name} {account.adapter}"
						onSelect={() => run(() => onselect({ kind: 'provider', id: account.id }))}
					>
						<ProviderIcon kind={account.adapter} class="size-5 rounded [&_svg]:size-3" />
						{account.name}
					</Command.Item>
				{/each}
				{#each pools as pool (pool.id)}
					<Command.Item
						value="jump pool {pool.name}"
						onSelect={() => run(() => onselect({ kind: 'pool', id: pool.id }))}
					>
						<LayersIcon /> Pool · {pool.name}
					</Command.Item>
				{/each}
				{#each remoteNodes as node (node.id)}
					<Command.Item
						value="jump node machine {node.name}"
						onSelect={() => run(() => onselect({ kind: 'machine', id: node.id }))}
					>
						<ServerIcon />
						{node.name}
					</Command.Item>
				{/each}
			</Command.Group>
		{/if}
	</Command.List>
</Command.Dialog>
