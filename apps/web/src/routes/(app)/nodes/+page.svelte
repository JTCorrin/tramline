<script lang="ts">
	import { api } from '#lib/api.js';
	import AlertList from '#lib/components/metrics/alert-list.svelte';
	import AddNode from '#lib/components/nodes/add-node.svelte';
	import ComparePrices from '#lib/components/nodes/compare-prices.svelte';
	import ComputeAccounts from '#lib/components/nodes/compute-accounts.svelte';
	import InstallAdmins from '#lib/components/nodes/install-admins.svelte';
	import NodeCard from '#lib/components/nodes/node-card.svelte';
	import NodePools from '#lib/components/nodes/node-pools.svelte';
	import PublicAccess from '#lib/components/nodes/public-access.svelte';
	import { reportError } from '#lib/forms.js';
	import { startPolling } from '#lib/poll.js';
	import type { Alert, NodeSummary } from '@tramline/contracts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	let nodes = $derived<NodeSummary[]>(data.nodes);
	let computeAccounts = $derived(data.accounts);
	let provisioning = $derived(data.provisioning);
	let publicAccess = $derived(data.access);
	let nodePools = $derived(data.pools);
	let admins = $derived(data.admins);
	let alerts = $state<Alert[]>([]);

	$effect(() => {
		// health and placement change without page events, so poll gently
		void loadAlerts();
		return startPolling(refresh, 5_000);
	});

	async function refresh() {
		try {
			nodes = await api().nodes.getAll();
			// a machine that just enrolled leaves the provisioning list
			if (provisioning.length) provisioning = await api().adapters.provisioning();
			await loadAlerts();
		} catch {
			// keep showing the last list
		}
	}

	async function loadAlerts() {
		alerts = (
			await api()
				.metrics.alerts()
				.catch(() => alerts)
		).filter((a) => a.nodeId);
	}
</script>

<svelte:head><title>Nodes · Tramline</title></svelte:head>

<main class="mx-auto w-full max-w-3xl space-y-6 p-6">
	<div>
		<h1 class="text-xl font-semibold tracking-tight">Nodes</h1>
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
			oncreated={() =>
				api()
					.adapters.provisioning()
					.then((list) => (provisioning = list))
					.catch(reportError)}
		/>
		<NodePools accounts={computeAccounts} bind:pools={nodePools} />
		<ComputeAccounts adapters={data.adapters} bind:accounts={computeAccounts} />
		{#if publicAccess}
			<PublicAccess bind:access={publicAccess} {nodes} />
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
				onupdated={(updated) => (nodes = nodes.map((n) => (n.id === updated.id ? updated : n)))}
			/>
		{/each}
	</ul>
</main>
