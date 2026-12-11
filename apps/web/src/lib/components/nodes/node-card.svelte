<script lang="ts">
	import { copyText } from '#lib/clipboard.js';
	import { api } from '#lib/api.js';
	import NodeMetrics from '#lib/components/metrics/node-metrics.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import { money, timeAgo } from '#lib/format.js';
	import { cn } from '#lib/utils.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import ServerIcon from '@lucide/svelte/icons/server';
	import type { NodeSummary, PublicAccess, UpdateNode } from '@tramline/contracts';
	import { toast } from 'svelte-sonner';
	import MoveServicesDialog from './dialogs/move-services-dialog.svelte';
	import NodeMoves from './node-moves.svelte';
	import MachineRestart, {
		machineBadge,
		restartMachine,
		restarting
	} from './machine-restart.svelte';
	import SshFailures from './ssh-failures.svelte';

	let {
		node,
		canManage,
		publicAccess,
		onrefresh,
		onupdated
	}: {
		node: NodeSummary;
		canManage: boolean;
		publicAccess: PublicAccess | null;
		onrefresh: () => Promise<void>;
		onupdated: (node: NodeSummary) => void;
	} = $props();

	let charted = $state(false);
	let manualUpdate = $state(false);
	/** The move dialog, as a move or as a drain; null when closed. */
	let moving = $state<'move' | 'drain' | null>(null);
	let movesShown = $state(0);
	/** Bumped to redraw the edge switch, undoing a flip that didn't happen. */
	let edgeSwitch = $state(0);

	const STATUS_DOT = { online: 'bg-emerald-400', offline: 'bg-zinc-500', error: 'bg-red-500' };
	const percent = (used: number, total: number | null) =>
		total ? Math.min(100, Math.round((used / total) * 100)) : 0;
	const cores = (n: number) => `${Math.round(n * 100) / 100} CPU${n === 1 ? '' : 's'}`;
	const gb = (mb: number) => `${(mb / 1024).toFixed(mb < 10_240 ? 1 : 0)} GB`;
	const agentVersion = (version: string) =>
		/^[0-9a-f]{40}$/.test(version) ? version.slice(0, 7) : version;

	const updating = $derived(
		node.agent.update?.state === 'requested' || node.agent.update?.state === 'running'
	);

	/** Only fresh outcomes are worth a line; old ones would sit there forever. */
	const recentlyFinished = $derived(
		!!node.agent.update?.finishedAt &&
			Date.now() - Date.parse(node.agent.update.finishedAt) < 3600_000 &&
			// the regular check finding nothing new isn't news
			!(
				node.agent.update.automatic &&
				node.agent.update.state === 'succeeded' &&
				node.agent.update.detail?.startsWith('Already up to date')
			)
	);

	const updateCommand = () =>
		`curl -fsSL ${publicAccess?.agentUrl ?? location.origin}/install.sh | sudo sh -s -- --update`;

	async function configure(input: UpdateNode) {
		try {
			await api().nodes.update(node.id, input);
			await onrefresh();
			return true;
		} catch (error) {
			reportError(error);
			return false;
		}
	}

	async function act(action: 'cordon' | 'uncordon' | 'remove') {
		try {
			if (action === 'remove') {
				const machine = node.account ? ` Its machine on ${node.account.name} is destroyed.` : '';
				if (
					!(await confirmAction({
						title: `Remove ${node.name}?`,
						description: `Its agent stops being able to connect.${machine}`,
						confirmLabel: 'Remove',
						destructive: true
					}))
				)
					return;
				await api().nodes.remove(node.id);
				toast.success(`Removed ${node.name}`);
			} else {
				await api().nodes.update(node.id, { cordoned: action === 'cordon' });
			}
			await onrefresh();
		} catch (error) {
			reportError(error);
		}
	}

	async function updateAgent() {
		if (!node.agent.canUpdate) {
			manualUpdate = !manualUpdate;
			return;
		}
		if (
			!(await confirmAction({
				title: `Update ${node.name}'s agent?`,
				description:
					"If there's a newer image, the agent restarts on it. Its deployments keep running; the mesh and TCP proxies on it restart, which takes a few seconds.",
				confirmLabel: 'Update agent'
			}))
		)
			return;
		try {
			onupdated(await api().nodes.updateAgent(node.id));
		} catch (error) {
			reportError(error);
		}
	}

	async function setEdge(edge: boolean) {
		const message =
			node.edgePorts === 'managed'
				? `Opens TCP 80 and 443 on ${node.name} to the internet. Only services with a public domain are reachable through them; everything else on the node stays private.`
				: `Serving public domains needs TCP 80 and 443 to reach ${node.name}; open them on your router or firewall.`;
		// turning it off needs no asking; on a managed node it closes the ports
		const accepted =
			!edge ||
			(await confirmAction({
				title: `Enable edge on ${node.name}?`,
				description: message,
				confirmLabel: 'Enable edge'
			}));
		const done = accepted && (await configure({ edge }));
		if (!done) edgeSwitch++;
	}
</script>

<li class="rounded-xl border bg-card p-4" data-testid="node-row" data-node={node.name}>
	<div class="flex flex-wrap items-center gap-3">
		<ServerIcon class="size-4 text-muted-foreground" />
		<span class="font-medium">{node.name}</span>
		<span class="flex items-center gap-1.5 text-xs text-muted-foreground">
			<span class={cn('size-2 rounded-full', STATUS_DOT[node.status])}></span>
			{node.status}
		</span>
		{#if restarting(node)}
			<Badge variant="secondary" data-testid="node-restarting">{machineBadge(node)}</Badge>
		{/if}
		{#if node.reclaimedAt}
			<Badge variant="secondary" data-testid="node-reclaimed">Taken back</Badge>
		{:else if node.draining}
			<Badge variant="secondary">Draining</Badge>
		{:else if node.cordoned}
			<Badge variant="secondary">Cordoned</Badge>
		{/if}
		{#if node.edge}<Badge variant="outline">Edge</Badge>{/if}
		{#if node.spot}<Badge variant="outline">Spot</Badge>{/if}
		{#if node.pool}<Badge variant="outline">Pool {node.pool.name}</Badge>{/if}
		<span class="ml-auto text-xs text-muted-foreground">
			{node.deployments} deployment{node.deployments === 1 ? '' : 's'}
		</span>
	</div>
	<div class="mt-2 text-xs text-muted-foreground">
		{node.hostname ?? 'not connected yet'}
		{#if node.cpus}· {node.cpus} CPUs{/if}
		{#if node.memoryMb}· {gb(node.memoryMb)}{/if}
		{#if node.gpus.length}· {node.gpus.length}× {node.gpus[0]!.model}{node.gpus[0]!.vramMb
				? ` ${Math.round(node.gpus[0]!.vramMb / 1024)} GB`
				: ''}{#if node.gpuRuntime}, {node.allocatedGpus} in use{/if}{/if}
		{#if node.dockerVersion}· Docker {node.dockerVersion}{/if}
		{#if node.agent.version}· agent {agentVersion(node.agent.version)}{/if}
		{#if node.account}· on {node.account.name}{/if}
		{#if node.cost.monthly !== null}<span data-testid="node-cost"
				>· {money(node.cost.monthly)}/mo{node.cost.source === 'entered' ? ' (entered)' : ''}</span
			>{/if}
		{#if node.cost.spent > 0}<span data-testid="node-spent"
				>· {money(node.cost.spent)} this month</span
			>{/if}
		{#if node.lastSeenAt && node.status !== 'online'}· last seen {timeAgo(node.lastSeenAt)}{/if}
	</div>
	{#if node.error}<p class="mt-1 text-xs text-red-400">{node.error}</p>{/if}
	{#if node.machineAction || (canManage && node.restart === 'managed' && node.status === 'offline')}
		<div class="mt-2"><MachineRestart {node} {canManage} {onupdated} /></div>
	{/if}
	{#if node.reclaimedAt}
		<p class="mt-1 text-xs text-muted-foreground">
			{node.account?.name ?? 'Its provider'} took this spot machine back {timeAgo(
				node.reclaimedAt
			)}. Its services are moving to other nodes, and it's removed once nothing is left on it.
		</p>
	{/if}
	{#if node.status === 'online' && node.containment && node.containment.state !== 'active' && node.containment.state !== 'starting'}
		<p class="mt-1 text-xs text-amber-600 dark:text-amber-400" data-testid="not-contained">
			Service containers here aren't contained, so they can reach the LAN, the mesh and the node
			itself. {node.containment.detail ?? ''}
		</p>
	{/if}
	{#if node.gpus.length && !node.gpuRuntime && node.status === 'online'}
		<p class="mt-1 text-xs text-amber-600 dark:text-amber-400" data-testid="no-gpu-runtime">
			This node has GPUs, but Docker can't hand them to containers, so no GPU work runs here.
			Install the NVIDIA container toolkit and run
			<code>sudo nvidia-ctk runtime configure --runtime=docker</code>, then restart Docker.
		</p>
	{/if}
	{#if updating}
		<p
			class="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
			data-testid="agent-update"
		>
			<Loader2Icon class="size-3 animate-spin" />
			Updating the agent{node.agent.update?.detail ? `: ${node.agent.update.detail}` : '…'}
		</p>
	{:else if recentlyFinished && node.agent.update?.state === 'failed'}
		<p class="mt-1 text-xs text-red-400" data-testid="agent-update">
			Agent update failed: {node.agent.update.error}
		</p>
	{:else if recentlyFinished && node.agent.update?.state === 'succeeded'}
		<p class="mt-1 text-xs text-muted-foreground" data-testid="agent-update">
			Agent: {node.agent.update.detail ?? 'updated'}
		</p>
	{/if}
	{#if node.mesh}
		<div class="mt-1 text-xs text-muted-foreground" data-testid="node-mesh">
			Mesh {node.mesh.address} ·
			{node.mesh.endpoint ? `reachable at ${node.mesh.endpoint}` : 'behind NAT'}
			{#each node.mesh.relayed as r (r.node)}· reaches {r.node} via {r.via}{/each}
		</div>
		{#if node.mesh.unreachable.length}
			<p class="mt-1 text-xs text-amber-400">
				Can't reach {node.mesh.unreachable.join(', ')}: neither side has a public address, and no
				node can relay. Give one of them a mesh endpoint.
			</p>
		{/if}
	{/if}
	{#if node.memoryMb || node.cpus}
		<div class="mt-3 grid gap-3 sm:grid-cols-2" data-testid="node-reserved">
			{#if node.memoryMb}
				<div class="space-y-1">
					<div class="h-1.5 overflow-hidden rounded-full bg-muted">
						<div
							class="h-full bg-foreground/60"
							style="width: {percent(node.allocatedMemoryMb, node.memoryMb)}%"
						></div>
					</div>
					<div class="text-xs text-muted-foreground">
						Memory: {gb(node.allocatedMemoryMb)} of {gb(node.memoryMb)} reserved
					</div>
				</div>
			{/if}
			{#if node.cpus}
				<div class="space-y-1">
					<div class="h-1.5 overflow-hidden rounded-full bg-muted">
						<div
							class="h-full bg-foreground/60"
							style="width: {percent(node.allocatedCpus, node.cpus)}%"
						></div>
					</div>
					<div class="text-xs text-muted-foreground">
						CPU: {cores(node.allocatedCpus)} of {cores(node.cpus)} reserved
					</div>
				</div>
			{/if}
		</div>
	{/if}
	<div class="mt-3">
		<button
			type="button"
			class="text-xs text-muted-foreground underline-offset-2 hover:underline"
			aria-expanded={charted}
			onclick={() => (charted = !charted)}>{charted ? 'Hide metrics' : 'Show metrics'}</button
		>
		{#if charted}
			<div class="mt-2"><NodeMetrics nodeId={node.id} /></div>
		{/if}
		{#if canManage}<SshFailures {node} />{/if}
	</div>
	{#if canManage}
		<div class="mt-3 flex flex-wrap gap-2">
			{#if node.cordoned}
				<Button size="sm" variant="outline" onclick={() => act('uncordon')}>Uncordon</Button>
			{:else}
				<Button size="sm" variant="outline" onclick={() => act('cordon')}>Cordon</Button>
			{/if}
			{#if !node.draining}
				<Button size="sm" variant="outline" onclick={() => (moving = 'drain')}>Drain</Button>
			{/if}
			<Button size="sm" variant="outline" onclick={() => (moving = 'move')}>Move services</Button>
			{#if node.agent.version && node.status !== 'offline' && (node.agent.canUpdate || node.name !== 'local')}
				<Button size="sm" variant="outline" disabled={updating} onclick={updateAgent}
					>Update agent</Button
				>
			{/if}
			{#if node.restart === 'managed' && node.status !== 'offline'}
				<Button
					size="sm"
					variant="outline"
					disabled={restarting(node)}
					onclick={() => restartMachine(node, onupdated)}>Restart</Button
				>
			{/if}
			{#if node.name !== 'local'}
				<Button size="sm" variant="ghost" onclick={() => act('remove')}>Remove</Button>
			{/if}
		</div>
		<NodeMoves nodeId={node.id} refresh={movesShown} />
		{#if moving}
			<MoveServicesDialog
				bind:open={() => moving !== null, (value) => !value && (moving = null)}
				{node}
				mode={moving}
				ondone={async () => {
					movesShown++;
					await onrefresh();
				}}
			/>
		{/if}
		{#if manualUpdate && !node.agent.canUpdate}
			<div class="mt-3 space-y-2 rounded-lg border p-3 text-xs" data-testid="manual-update">
				<p>
					This agent is from before updates from here (or doesn't run in a container). Run this once
					on {node.name}; it keeps the node's identity and settings, and later updates work from
					this page.
				</p>
				<div class="flex items-center gap-2">
					<code class="flex-1 overflow-x-auto rounded bg-muted px-2 py-1.5 font-mono"
						>{updateCommand()}</code
					>
					<Button size="sm" variant="outline" onclick={() => copyText(updateCommand())}>Copy</Button
					>
				</div>
			</div>
		{/if}
		<div class="mt-3 flex flex-wrap items-center gap-4 text-sm">
			<label class="flex items-center gap-2">
				{#key edgeSwitch}
					<Switch checked={node.edge} onCheckedChange={setEdge} aria-label="Edge node" />
				{/key}
				Edge: serve every public domain
			</label>
			<form
				class="flex items-center gap-2"
				onsubmit={(event) => {
					event.preventDefault();
					const value = new FormData(event.currentTarget).get('endpoint');
					void configure({ meshEndpoint: String(value ?? '').trim() || null });
				}}
			>
				<Input
					name="endpoint"
					class="h-8 w-56 font-mono text-xs"
					placeholder="Mesh endpoint, e.g. 203.0.113.7:51820"
					aria-label="Mesh endpoint"
					value={node.mesh?.endpoint ?? ''}
				/>
				<Button size="sm" variant="outline" type="submit">Save</Button>
			</form>
			<form
				class="flex items-center gap-2"
				onsubmit={(event) => {
					event.preventDefault();
					const value = String(new FormData(event.currentTarget).get('cost') ?? '').trim();
					void configure({ monthlyCost: value === '' ? null : Number(value) });
				}}
			>
				<Input
					name="cost"
					type="number"
					min="0"
					step="0.01"
					class="h-8 w-40 text-xs"
					placeholder={node.cost.source === 'provider' && node.cost.monthly !== null
						? `${money(node.cost.monthly)}/mo from provider`
						: '$ a month'}
					aria-label="Monthly cost"
					title="What this machine costs a month, in US dollars. Leave empty to use the provider's price."
					value={node.cost.source === 'entered' ? String(node.cost.monthly) : ''}
				/>
				<Button size="sm" variant="outline" type="submit">Save cost</Button>
			</form>
		</div>
	{/if}
</li>
