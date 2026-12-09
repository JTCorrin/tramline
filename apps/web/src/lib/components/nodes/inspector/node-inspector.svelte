<script lang="ts">
	import ControlPlaneVersion from './control-plane-version.svelte';
	import Logo from '#lib/components/logo.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import { timeAgo } from '#lib/format.js';
	import { cn } from '#lib/utils.js';
	import GlobeLockIcon from '@lucide/svelte/icons/globe-lock';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import ServerIcon from '@lucide/svelte/icons/server';
	import XIcon from '@lucide/svelte/icons/x';
	import type { InstallAdmin } from '@tramline/client';
	import type {
		AdapterAccount,
		AdapterInfo,
		Alert,
		NodePool,
		NodeSummary,
		ProvisioningNode,
		PublicAccess
	} from '@tramline/contracts';
	import type { Selection } from '../canvas/graph';
	import ProviderIcon from '../canvas/provider-icon.svelte';
	import InstallAdmins from '../install-admins.svelte';
	import MachineDetails from './machine-details.svelte';
	import PoolDetails from './pool-details.svelte';
	import ProviderDetails from './provider-details.svelte';
	import TunnelDetails from './tunnel-details.svelte';

	let {
		selection,
		nodes,
		adapters,
		accounts,
		provisioning,
		pools,
		access,
		alerts,
		admins = $bindable(),
		canManage,
		onclose,
		onselect,
		onsetupTunnel,
		onaddProvider,
		oneditAccount,
		onremoveAccount,
		onremoveTunnel,
		onprovisionMachine,
		oncreatePool,
		ondestroyProvisioning,
		onrefresh,
		onnodeUpdated,
		onaccessUpdated,
		onpoolUpdated,
		onpoolRemoved
	}: {
		selection: Selection;
		nodes: NodeSummary[];
		adapters: AdapterInfo[];
		accounts: AdapterAccount[];
		provisioning: ProvisioningNode[];
		pools: NodePool[];
		access: PublicAccess | null;
		alerts: Alert[];
		admins: InstallAdmin[];
		canManage: boolean;
		onclose: () => void;
		onselect: (sel: Selection | null) => void;
		onsetupTunnel: () => void;
		onaddProvider: () => void;
		oneditAccount: (account: AdapterAccount) => void;
		onremoveAccount: (account: AdapterAccount) => void;
		onremoveTunnel: () => Promise<void>;
		onprovisionMachine: (accountId: string) => void;
		oncreatePool: (accountId: string) => void;
		ondestroyProvisioning: (pending: ProvisioningNode) => void;
		onrefresh: () => Promise<void>;
		onnodeUpdated: (node: NodeSummary) => void;
		onaccessUpdated: (access: PublicAccess) => void;
		onpoolUpdated: (pool: NodePool) => void;
		onpoolRemoved: (poolId: string, remaining: NodePool | null) => void;
	} = $props();

	const STATUS_DOT = { online: 'bg-emerald-400', offline: 'bg-zinc-500', error: 'bg-red-500' };
	const SLOW_MS = 5 * 60_000;
	const slow = (pending: ProvisioningNode) =>
		!pending.expired && Date.now() - new Date(pending.createdAt).getTime() > SLOW_MS;

	const localNode = $derived(nodes.find((n) => n.name === 'local') ?? null);
	const machine = $derived(
		selection.kind === 'machine' ? (nodes.find((n) => n.id === selection.id) ?? null) : null
	);
	const account = $derived(
		selection.kind === 'provider' ? (accounts.find((a) => a.id === selection.id) ?? null) : null
	);
	const accountAdapter = $derived(
		account ? (adapters.find((a) => a.id === account.adapter) ?? null) : null
	);
	const pool = $derived(
		selection.kind === 'pool' ? (pools.find((p) => p.id === selection.id) ?? null) : null
	);
	const pending = $derived(
		selection.kind === 'provisioning'
			? (provisioning.find((p) => p.id === selection.id) ?? null)
			: null
	);

	let cpFallbackTab = $state('overview');
</script>

<aside
	class="absolute inset-y-0 right-0 z-20 flex w-full max-w-xl flex-col border-l bg-background shadow-2xl"
	aria-label="Node inspector"
	data-testid="node-inspector"
	data-kind={selection.kind}
	data-id={'id' in selection ? selection.id : undefined}
>
	{#if selection.kind === 'controlPlane'}
		<header class="flex items-center gap-3 border-b px-4 py-3">
			<Logo class="shrink-0 [&_svg]:size-8" />
			<div class="min-w-0 flex-1">
				<h2 class="truncate font-semibold">Tramline Control Plane</h2>
				<div class="flex items-center gap-2 text-xs text-muted-foreground">
					{#if localNode}
						<span class="inline-flex items-center gap-1.5">
							<span class={cn('size-2 rounded-full', STATUS_DOT[localNode.status])}></span>
							local · {localNode.status}
						</span>
					{:else}
						<span>Control plane only</span>
					{/if}
					{#if access?.agentUrl}
						<span class="truncate font-mono">· {access.agentUrl}</span>
					{/if}
				</div>
			</div>
			<Button variant="ghost" size="icon-sm" aria-label="Close panel" onclick={onclose}>
				<XIcon />
			</Button>
		</header>

		{#if canManage}
			<ControlPlaneVersion />
		{/if}

		{#if canManage && !access?.tunnel}
			<div class="flex items-center justify-between gap-3 border-b bg-muted/30 px-4 py-2.5 text-xs">
				<div class="min-w-0">
					<span class="font-medium">Public access:</span>
					{#if access?.agentUrl}
						<code class="font-mono">{access.agentUrl}</code>
					{:else}
						<span class="text-muted-foreground">Local address only</span>
					{/if}
				</div>
				<Button size="sm" variant="outline" class="h-7 shrink-0 text-xs" onclick={onsetupTunnel}>
					<GlobeLockIcon class="size-3.5" /> Set up tunnel
				</Button>
			</div>
		{/if}

		{#if localNode}
			<MachineDetails
				node={localNode}
				{canManage}
				publicAccess={access}
				alerts={alerts.filter((a) => a.nodeId === localNode.id)}
				{onrefresh}
				onupdated={onnodeUpdated}
			>
				{#snippet extraTabs()}
					{#if canManage}
						<Tabs.Trigger value="admins">Admins ({admins.length})</Tabs.Trigger>
					{/if}
				{/snippet}
				{#snippet extraPanels()}
					{#if canManage}
						<Tabs.Content value="admins" class="p-4">
							<InstallAdmins awaitingSetup={false} canManage={true} bind:admins />
						</Tabs.Content>
					{/if}
				{/snippet}
			</MachineDetails>
		{:else}
			<Tabs.Root bind:value={cpFallbackTab} class="flex min-h-0 flex-1 flex-col gap-0">
				<Tabs.List class="mx-4 mt-3">
					<Tabs.Trigger value="overview">Overview</Tabs.Trigger>
					{#if canManage}
						<Tabs.Trigger value="admins">Admins ({admins.length})</Tabs.Trigger>
					{/if}
				</Tabs.List>
				<div class="min-h-0 flex-1 overflow-y-auto">
					<Tabs.Content value="overview" class="space-y-3 p-4 text-sm">
						<p class="text-muted-foreground">
							This Tramline control plane is running without a co-located <code>local</code> agent. Connect
							a Public Access Tunnel and add compute providers or manual machines to run workloads.
						</p>
					</Tabs.Content>
					{#if canManage}
						<Tabs.Content value="admins" class="p-4">
							<InstallAdmins awaitingSetup={false} canManage={true} bind:admins />
						</Tabs.Content>
					{/if}
				</div>
			</Tabs.Root>
		{/if}
	{:else if selection.kind === 'tunnel' && access?.tunnel}
		<header class="flex items-center gap-3 border-b px-4 py-3">
			<ProviderIcon kind="tunnel" />
			<div class="min-w-0 flex-1">
				<h2 class="truncate font-semibold">Public Access Tunnel</h2>
				<div class="truncate font-mono text-xs text-muted-foreground">{access.tunnel.hostname}</div>
			</div>
			<Button variant="ghost" size="icon-sm" aria-label="Close panel" onclick={onclose}>
				<XIcon />
			</Button>
		</header>
		<TunnelDetails
			tunnel={access.tunnel}
			{nodes}
			{canManage}
			onupdated={onaccessUpdated}
			onremove={onremoveTunnel}
			{onaddProvider}
		/>
	{:else if account}
		<header class="flex items-center gap-3 border-b px-4 py-3">
			<ProviderIcon kind={account.adapter} />
			<div class="min-w-0 flex-1">
				<h2 class="truncate font-semibold">{account.name}</h2>
				<div class="text-xs text-muted-foreground">
					{accountAdapter?.name ?? account.adapter} · {account.nodes} node{account.nodes === 1
						? ''
						: 's'}
				</div>
			</div>
			<Button variant="ghost" size="icon-sm" aria-label="Close panel" onclick={onclose}>
				<XIcon />
			</Button>
		</header>
		<ProviderDetails
			{account}
			adapter={accountAdapter}
			{nodes}
			{provisioning}
			{pools}
			{canManage}
			{onselect}
			onprovision={() => onprovisionMachine(account.id)}
			oncreatePool={() => oncreatePool(account.id)}
			onedit={() => oneditAccount(account)}
			onremove={() => onremoveAccount(account)}
			{ondestroyProvisioning}
		/>
	{:else if pool}
		<header class="flex items-center gap-3 border-b px-4 py-3">
			<ProviderIcon kind="pool" />
			<div class="min-w-0 flex-1">
				<h2 class="truncate font-semibold">{pool.name}</h2>
				<div class="text-xs text-muted-foreground">
					Node pool · {pool.account.name}
				</div>
			</div>
			<Button variant="ghost" size="icon-sm" aria-label="Close panel" onclick={onclose}>
				<XIcon />
			</Button>
		</header>
		<PoolDetails
			{pool}
			{canManage}
			onupdated={onpoolUpdated}
			onremoved={onpoolRemoved}
			{onrefresh}
		/>
	{:else if machine}
		<header class="flex items-center gap-3 border-b px-4 py-3">
			<span class="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted">
				<ServerIcon class="size-4 text-muted-foreground" />
			</span>
			<div class="min-w-0 flex-1">
				<h2 class="truncate font-semibold">{machine.name}</h2>
				<div class="flex items-center gap-2 text-xs text-muted-foreground">
					<span class="inline-flex items-center gap-1.5">
						<span class={cn('size-2 rounded-full', STATUS_DOT[machine.status])}></span>
						{machine.status}
					</span>
					{#if machine.account}
						<span>· {machine.account.name}</span>
					{:else}
						<span>· Manual</span>
					{/if}
				</div>
			</div>
			<Button variant="ghost" size="icon-sm" aria-label="Close panel" onclick={onclose}>
				<XIcon />
			</Button>
		</header>
		<MachineDetails
			node={machine}
			{canManage}
			publicAccess={access}
			alerts={alerts.filter((a) => a.nodeId === machine.id)}
			{onrefresh}
			onupdated={onnodeUpdated}
			onremoved={onclose}
		/>
	{:else if pending}
		<header class="flex items-center gap-3 border-b px-4 py-3">
			<span class="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted">
				<Loader2Icon
					class={cn('size-4 text-muted-foreground', !pending.expired && 'animate-spin')}
				/>
			</span>
			<div class="min-w-0 flex-1">
				<h2 class="truncate font-semibold">{pending.name}</h2>
				<div class="text-xs text-muted-foreground">
					{pending.account.name}{pending.offer ? ` · ${pending.offer}` : ''}
				</div>
			</div>
			<Button variant="ghost" size="icon-sm" aria-label="Close panel" onclick={onclose}>
				<XIcon />
			</Button>
		</header>
		<div class="space-y-4 p-4 text-sm" data-testid="provisioning-inspector">
			<div class="flex items-center gap-2">
				{#if pending.expired}
					<Badge variant="destructive">Never enrolled</Badge>
				{:else}
					<Badge variant="secondary">Waiting to enroll</Badge>
				{/if}
				<span class="text-xs text-muted-foreground">Created {timeAgo(pending.createdAt)}</span>
			</div>

			{#if slow(pending)}
				<p
					class="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs"
					data-testid="slow"
				>
					Most machines join within 5 minutes. Check that Public Access Tunnel shows Connected and
					the address is reachable. A size under 1 GB of memory may never finish installing; destroy
					it and pick a bigger one.
				</p>
			{:else if !pending.expired}
				<p class="text-xs text-muted-foreground" data-testid="expected-wait">
					It boots, installs Docker and the agent, then joins automatically. This usually takes 2–5
					minutes.
				</p>
			{/if}

			{#if canManage}
				<Button
					size="sm"
					variant="destructive"
					onclick={() => {
						ondestroyProvisioning(pending);
						onclose();
					}}
				>
					Destroy
				</Button>
			{/if}
		</div>
	{/if}
</aside>
