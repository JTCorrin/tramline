<script lang="ts">
	import { api } from '#lib/api.js';
	import { copyText } from '#lib/clipboard.js';
	import NodeMetrics from '#lib/components/metrics/node-metrics.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import { money, timeAgo } from '#lib/format.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type {
		Alert,
		CreatedJoinToken,
		NodeBuilds,
		NodeSummary,
		PublicAccess,
		UpdateNode
	} from '@tramline/contracts';
	import type { Snippet } from 'svelte';
	import { toast } from 'svelte-sonner';
	import MoveServicesDialog from '../dialogs/move-services-dialog.svelte';
	import NodeMoves from '../node-moves.svelte';
	import ResizeMachineDialog from '../dialogs/resize-machine-dialog.svelte';
	import UnconfirmedHello from '../unconfirmed-hello.svelte';
	import MachineRestart, {
		machineBadge,
		restartMachine,
		restarting
	} from '../machine-restart.svelte';
	import SshFailures from '../ssh-failures.svelte';

	let {
		node,
		canManage,
		publicAccess,
		alerts = [],
		extraTabs,
		extraPanels,
		onrefresh,
		onupdated,
		onremoved
	}: {
		node: NodeSummary;
		canManage: boolean;
		publicAccess: PublicAccess | null;
		alerts?: Alert[];
		extraTabs?: Snippet;
		extraPanels?: Snippet;
		onrefresh: () => Promise<void>;
		onupdated: (node: NodeSummary) => void;
		onremoved?: () => void;
	} = $props();

	let tab = $state('overview');
	let manualUpdate = $state(false);
	/** The move dialog, as a move or as a drain; null when closed. */
	let moving = $state<'move' | 'drain' | null>(null);
	let movesShown = $state(0);
	let edgeSwitch = $state(0);
	let registrySwitch = $state(0);

	const BUILDS: Record<NodeBuilds, string> = {
		any: 'Builds its services',
		only: 'Build machine: builds only',
		never: 'Never builds'
	};

	const percent = (used: number, total: number | null) =>
		total ? Math.min(100, Math.round((used / total) * 100)) : 0;
	const cores = (n: number) => `${Math.round(n * 100) / 100} CPU${n === 1 ? '' : 's'}`;
	const gb = (mb: number) => `${(mb / 1024).toFixed(mb < 10_240 ? 1 : 0)} GB`;
	const agentVersion = (version: string) =>
		/^[0-9a-f]{40}$/.test(version) ? version.slice(0, 7) : version;

	const updating = $derived(
		node.agent.update?.state === 'requested' || node.agent.update?.state === 'running'
	);

	const recentlyFinished = $derived(
		!!node.agent.update?.finishedAt &&
			Date.now() - Date.parse(node.agent.update.finishedAt) < 3600_000 &&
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
				onremoved?.();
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

	/** The command that enrolls the machine again after its token was replaced; shown once. */
	let replacement = $state<CreatedJoinToken | null>(null);

	async function replaceToken() {
		const local = node.name === 'local';
		if (
			!(await confirmAction({
				title: `Replace ${node.name}'s token?`,
				description: local
					? 'Its agent picks up a new token from the data directory within a minute. Anyone holding the old one is shut out.'
					: "The old token stops working now, so the node goes offline until you run the command you'll get on its machine. It comes back as the same node; its services keep running meanwhile, but nothing new reaches them.",
				confirmLabel: 'Replace token',
				destructive: !local
			}))
		)
			return;
		try {
			const replaced = await api().nodes.replaceToken(node.id);
			replacement = replaced.join;
			toast.success(
				local ? `Replaced ${node.name}'s token` : `${node.name}'s old token no longer works`
			);
			await onrefresh();
		} catch (error) {
			reportError(error);
		}
	}

	// growing the disk: the size asked for, while the form is open
	let resizeTo = $state<number | null>(null);
	let resizing = $state(false);
	const diskGb = $derived(node.disk ? Math.ceil(node.disk.totalMb / 1024) : null);
	const suggestedGb = $derived(Math.max(40, Math.ceil(((diskGb ?? 20) * 2) / 10) * 10));

	async function resizeDisk(event: SubmitEvent) {
		event.preventDefault();
		const sizeGb = resizeTo;
		if (!sizeGb) return;
		if (
			!(await confirmAction({
				title: `Grow ${node.name}'s disk to ${sizeGb} GB?`,
				description: `${node.account?.name ?? 'Its provider'} grows the disk, then the machine restarts so it can use the room: its services are down for a minute or two, and come back by themselves. A disk can't be made smaller again.`,
				confirmLabel: 'Resize and restart'
			}))
		)
			return;
		resizing = true;
		try {
			onupdated(await api().nodes.resizeDisk(node.id, { sizeGb }));
			resizeTo = null;
			toast.success(`${node.name}'s disk is ${sizeGb} GB; it's restarting`);
		} catch (error) {
			reportError(error);
		} finally {
			resizing = false;
		}
	}

	async function setEdge(edge: boolean) {
		const message =
			node.edgePorts === 'managed'
				? `Opens TCP 80 and 443 on ${node.name} to the internet. Only services with a public domain are reachable through them; everything else on the node stays private.`
				: `Serving public domains needs TCP 80 and 443 to reach ${node.name}; open them on your router or firewall.`;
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

	async function hostRegistry() {
		const accepted = await confirmAction({
			title: `Host the image registry on ${node.name}?`,
			description: `The registry starts empty here: images in the old one aren't copied over, so a service whose image was only there builds again the next time it moves to another node. Its images take room on ${node.name}'s disk.`,
			confirmLabel: 'Move the registry'
		});
		const done = accepted && (await configure({ registry: true }));
		if (!done) registrySwitch++;
	}
	let resizeOpen = $state(false);
</script>

<Tabs.Root bind:value={tab} class="flex min-h-0 flex-1 flex-col gap-0">
	<Tabs.List class="mx-4 mt-3">
		<Tabs.Trigger value="overview">Overview</Tabs.Trigger>
		<Tabs.Trigger value="metrics">Metrics</Tabs.Trigger>
		{#if canManage}
			<Tabs.Trigger value="settings">Settings</Tabs.Trigger>
		{/if}
		{@render extraTabs?.()}
	</Tabs.List>

	<div class="min-h-0 flex-1 overflow-y-auto">
		<Tabs.Content value="overview" class="space-y-4 p-4 text-sm">
			<div class="flex flex-wrap items-center gap-1.5">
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
				{#if node.registry}<Badge variant="outline">Registry</Badge>{/if}
				{#if node.builds === 'only'}<Badge variant="outline">Build machine</Badge>{/if}
				{#if node.builds === 'never'}<Badge variant="outline">No builds</Badge>{/if}
				{#if node.spot}<Badge variant="outline">Spot</Badge>{/if}
				{#if node.pool}<Badge variant="outline">Pool {node.pool.name}</Badge>{/if}
				<span class="ml-auto text-xs text-muted-foreground">
					{node.deployments} deployment{node.deployments === 1 ? '' : 's'}
				</span>
			</div>

			<div class="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground">
				{node.hostname ?? 'not connected yet'}
				{#if node.cpus}· {node.cpus} CPUs{/if}
				{#if node.memoryMb}· {gb(node.memoryMb)}{/if}
				{#if node.gpus.length}· {node.gpus.length}× {node.gpus[0]!.model}{node.gpus[0]!.vramMb
						? ` ${Math.round(node.gpus[0]!.vramMb / 1024)} GB`
						: ''}{#if node.gpuRuntime}, {node.allocatedGpus} in use{/if}{/if}
				{#if node.dockerVersion}· Docker {node.dockerVersion}{/if}
				{#if node.agent.version}· agent {agentVersion(node.agent.version)}{/if}
				{#if node.account}· on {node.account.name}{/if}
				{#if node.cost.monthly !== null}
					<span data-testid="node-cost">
						· {money(node.cost.monthly)}/mo{node.cost.source === 'entered' ? ' (entered)' : ''}
					</span>
				{/if}
				{#if node.cost.spent > 0}
					<span data-testid="node-spent">· {money(node.cost.spent)} this month</span>
				{/if}
				{#if node.lastSeenAt && node.status !== 'online'}
					· last seen {timeAgo(node.lastSeenAt)}
				{/if}
			</div>

			{#if node.error}
				<p class="rounded-lg border border-red-500/40 bg-red-500/5 p-3 text-xs text-red-400">
					{node.error}
				</p>
			{/if}

			<MachineRestart {node} {canManage} {onupdated} />
			<UnconfirmedHello {node} {canManage} {onupdated} />

			{#if alerts.length}
				<ul class="space-y-2">
					{#each alerts as alert (alert.id)}
						<li class="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs">
							{alert.message}
						</li>
					{/each}
				</ul>
			{/if}

			{#if node.reclaimedAt}
				<p class="text-xs text-muted-foreground">
					{node.account?.name ?? 'Its provider'} took this spot machine back {timeAgo(
						node.reclaimedAt
					)}. Its services are moving to other nodes, and it's removed once nothing is left on it.
				</p>
			{/if}

			{#if node.status === 'online' && node.containment && node.containment.state !== 'active' && node.containment.state !== 'starting'}
				<p
					class="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs text-amber-600 dark:text-amber-400"
					data-testid="not-contained"
				>
					Service containers here aren't contained, so they can reach the LAN, the mesh and the node
					itself. {node.containment.detail ?? ''}
				</p>
			{/if}

			{#if node.gpus.length && !node.gpuRuntime && node.status === 'online'}
				<p
					class="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs text-amber-600 dark:text-amber-400"
					data-testid="no-gpu-runtime"
				>
					This node has GPUs, but Docker can't hand them to containers. Install the NVIDIA container
					toolkit and run <code>sudo nvidia-ctk runtime configure --runtime=docker</code>, then
					restart Docker.
				</p>
			{/if}

			{#if updating}
				<p
					class="flex items-center gap-1.5 text-xs text-muted-foreground"
					data-testid="agent-update"
				>
					<Loader2Icon class="size-3 animate-spin" />
					Updating the agent{node.agent.update?.detail ? `: ${node.agent.update.detail}` : '…'}
				</p>
			{:else if recentlyFinished && node.agent.update?.state === 'failed'}
				<p class="text-xs text-red-400" data-testid="agent-update">
					Agent update failed: {node.agent.update.error}
				</p>
			{:else if recentlyFinished && node.agent.update?.state === 'succeeded'}
				<p class="text-xs text-muted-foreground" data-testid="agent-update">
					Agent: {node.agent.update.detail ?? 'updated'}
				</p>
			{/if}

			{#if node.mesh}
				<div class="space-y-1 rounded-lg border p-3 text-xs">
					<div class="text-muted-foreground" data-testid="node-mesh">
						Mesh {node.mesh.address} ·
						{node.mesh.endpoint ? `reachable at ${node.mesh.endpoint}` : 'behind NAT'}
						{#each node.mesh.relayed as r (r.node)}· reaches {r.node} via {r.via}{/each}
					</div>
					{#if node.mesh.unreachable.length}
						<p class="text-amber-500">
							Can't reach {node.mesh.unreachable.join(', ')}: neither side has a public address, and
							no node can relay. Set a mesh endpoint under Settings.
						</p>
					{/if}
				</div>
			{/if}

			{#if node.memoryMb || node.cpus || node.disk}
				<div class="grid gap-3 sm:grid-cols-2" data-testid="node-reserved">
					{#if node.memoryMb}
						<div class="space-y-1.5 rounded-lg border p-3">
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
						<div class="space-y-1.5 rounded-lg border p-3">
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
					{#if node.disk}
						<div class="space-y-1.5 rounded-lg border p-3" data-testid="node-disk">
							<div class="h-1.5 overflow-hidden rounded-full bg-muted">
								<div
									class={node.disk.usedMb / node.disk.totalMb >= 0.85
										? 'h-full bg-amber-500'
										: 'h-full bg-foreground/60'}
									style="width: {percent(node.disk.usedMb, node.disk.totalMb)}%"
								></div>
							</div>
							<div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
								<span>Disk: {gb(node.disk.usedMb)} of {gb(node.disk.totalMb)} used</span>
								{#if canManage && node.diskResize === 'managed' && node.status === 'online' && resizeTo === null}
									<Button
										size="sm"
										variant="ghost"
										class="h-6 px-2"
										onclick={() => (resizeTo = suggestedGb)}>Resize</Button
									>
								{/if}
							</div>
							{#if resizeTo !== null}
								<form class="flex items-end gap-2 pt-1" onsubmit={resizeDisk}>
									<Field.Field class="flex-1">
										<Field.Label for="disk-size" class="text-xs">New size (GB)</Field.Label>
										<Input
											id="disk-size"
											type="number"
											min={(diskGb ?? 9) + 1}
											max={16384}
											required
											bind:value={resizeTo}
										/>
									</Field.Field>
									<Button size="sm" type="submit" disabled={resizing}>Resize</Button>
									<Button size="sm" variant="ghost" type="button" onclick={() => (resizeTo = null)}
										>Cancel</Button
									>
								</form>
							{/if}
						</div>
					{/if}
				</div>
			{/if}

			{#if canManage}
				<div class="flex flex-wrap gap-2 pt-1">
					{#if node.cordoned}
						<Button size="sm" variant="outline" onclick={() => act('uncordon')}>Uncordon</Button>
					{:else}
						<Button size="sm" variant="outline" onclick={() => act('cordon')}>Cordon</Button>
					{/if}
					{#if !node.draining}
						<Button size="sm" variant="outline" onclick={() => (moving = 'drain')}>Drain</Button>
					{/if}
					<Button size="sm" variant="outline" onclick={() => (moving = 'move')}
						>Move services</Button
					>
					{#if node.agent.version && node.status !== 'offline' && (node.agent.canUpdate || node.name !== 'local')}
						<Button size="sm" variant="outline" disabled={updating} onclick={updateAgent}>
							Update agent
						</Button>
					{/if}
					{#if node.restart === 'managed' && node.status !== 'offline'}
						<Button
							size="sm"
							variant="outline"
							disabled={restarting(node)}
							onclick={() => restartMachine(node, onupdated)}
						>
							Restart
						</Button>
					{/if}
					{#if node.resize === 'managed'}
						<Button
							size="sm"
							variant="outline"
							disabled={restarting(node)}
							onclick={() => (resizeOpen = true)}
						>
							Change size
						</Button>
					{/if}
					<Button size="sm" variant="ghost" onclick={replaceToken}>Replace token</Button>
					{#if node.name !== 'local'}
						<Button size="sm" variant="ghost" onclick={() => act('remove')}>Remove</Button>
					{/if}
				</div>
				{#if replacement}
					<div
						class="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs"
						data-testid="replacement-command"
					>
						<p class="font-medium">
							Run this on {node.name}. It replaces the agent there and enrolls the machine again as
							{node.name}; the token works once and expires {timeAgo(replacement.expiresAt)}.
						</p>
						<div class="flex items-center gap-2">
							<code class="flex-1 overflow-x-auto rounded bg-muted px-2 py-1.5 font-mono">
								{replacement.command}
							</code>
							<Button size="sm" variant="outline" onclick={() => copyText(replacement!.command)}>
								Copy
							</Button>
						</div>
						<p class="text-muted-foreground">This is the only time it's shown.</p>
					</div>
				{/if}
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

				{#if node.resize === 'replace'}
					<p class="text-xs text-muted-foreground" data-testid="resize-replace">
						To change its size, add a node of the size you want, move {node.name}'s services to it,
						then remove {node.name}: {node.account?.name ?? 'its provider'} can't change the size of
						{node.spot ? 'a spot machine' : node.pool ? "a pool's machine" : 'this machine'} from here.
					</p>
				{/if}
				<ResizeMachineDialog bind:open={resizeOpen} {node} {onupdated} />

				{#if manualUpdate && !node.agent.canUpdate}
					<div class="space-y-2 rounded-lg border p-3 text-xs" data-testid="manual-update">
						<p>
							This agent is from before updates from here (or doesn't run in a container). Run this
							once on {node.name}; it keeps the node's identity and settings, and later updates work
							from this page.
						</p>
						<div class="flex items-center gap-2">
							<code class="flex-1 overflow-x-auto rounded bg-muted px-2 py-1.5 font-mono">
								{updateCommand()}
							</code>
							<Button size="sm" variant="outline" onclick={() => copyText(updateCommand())}>
								Copy
							</Button>
						</div>
					</div>
				{/if}
			{/if}
		</Tabs.Content>

		<Tabs.Content value="metrics" class="space-y-4 p-4">
			{#if tab === 'metrics'}
				<NodeMetrics nodeId={node.id} />
				{#if canManage}
					<SshFailures {node} />
				{/if}
			{/if}
		</Tabs.Content>

		{#if canManage}
			<Tabs.Content value="settings" class="space-y-5 p-4 text-sm">
				<Field.Field>
					<label class="flex items-center gap-2">
						{#key edgeSwitch}
							<Switch checked={node.edge} onCheckedChange={setEdge} aria-label="Edge node" />
						{/key}
						Edge: serve every public domain
					</label>
					<Field.Description>
						{node.edgePorts === 'managed'
							? 'Automatically opens TCP 80 and 443 in the provider firewall when enabled.'
							: 'Requires TCP 80 and 443 forwarded to this node on your router or firewall.'}
					</Field.Description>
				</Field.Field>

				<Field.Field>
					<Field.Label for="inspector-builds-{node.id}">Builds</Field.Label>
					<Select.Root
						type="single"
						value={node.builds}
						disabled={!!node.pool}
						onValueChange={(value) => void configure({ builds: value as NodeBuilds })}
					>
						<Select.Trigger id="inspector-builds-{node.id}" class="w-full" aria-label="Builds"
							>{BUILDS[node.builds]}</Select.Trigger
						>
						<Select.Content>
							{#each Object.entries(BUILDS) as [value, label] (value)}
								<Select.Item {value}>{label}</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
					<Field.Description>
						{node.pool
							? `Set on its pool, ${node.pool.name}.`
							: node.builds === 'only'
								? 'Builds every service from source and runs nothing else; images reach other nodes through the image registry. Services already here stay until they next deploy.'
								: node.builds === 'never'
									? 'Its services are built on another node and pulled from the image registry, so a build never takes its memory.'
									: 'Builds its own services from source, unless there are build machines.'}
					</Field.Description>
				</Field.Field>

				{#if node.registry || (node.mesh && node.features.includes('registry'))}
					<Field.Field>
						<label class="flex items-center gap-2">
							{#key registrySwitch}
								<Switch
									checked={node.registry}
									disabled={node.registry}
									onCheckedChange={(on) => (on ? hostRegistry() : registrySwitch++)}
									aria-label="Image registry"
								/>
							{/key}
							Image registry: keep the images Tramline builds
						</label>
						<Field.Description>
							{node.registry
								? 'Every node pulls built images from here. Switch it on for another node to move it.'
								: 'Moves the registry here, empty. Other nodes reach it over the mesh.'}
						</Field.Description>
					</Field.Field>
				{/if}

				<form
					class="space-y-2"
					onsubmit={(event) => {
						event.preventDefault();
						const value = new FormData(event.currentTarget).get('endpoint');
						void configure({ meshEndpoint: String(value ?? '').trim() || null });
					}}
				>
					<Field.Field>
						<Field.Label for="inspector-mesh-{node.id}">Mesh endpoint</Field.Label>
						<div class="flex gap-2">
							<Input
								id="inspector-mesh-{node.id}"
								name="endpoint"
								class="font-mono text-xs"
								placeholder="203.0.113.7:51820"
								aria-label="Mesh endpoint"
								value={node.mesh?.endpoint ?? ''}
							/>
							<Button size="sm" variant="outline" type="submit">Save</Button>
						</div>
						<Field.Description>
							Public <code>host:port</code> (UDP) where other nodes reach this machine's WireGuard mesh.
							One set here stays as it is; leave it empty to use the address the node reports, or its
							provider's after a restart.
						</Field.Description>
					</Field.Field>
				</form>

				<form
					class="space-y-2"
					onsubmit={(event) => {
						event.preventDefault();
						const value = String(new FormData(event.currentTarget).get('cost') ?? '').trim();
						void configure({ monthlyCost: value === '' ? null : Number(value) });
					}}
				>
					<Field.Field>
						<Field.Label for="inspector-cost-{node.id}">Monthly cost (USD)</Field.Label>
						<div class="flex gap-2">
							<Input
								id="inspector-cost-{node.id}"
								name="cost"
								type="number"
								min="0"
								step="0.01"
								class="text-xs"
								placeholder={node.cost.source === 'provider' && node.cost.monthly !== null
									? `${money(node.cost.monthly)}/mo from provider`
									: '$ a month'}
								aria-label="Monthly cost"
								value={node.cost.source === 'entered' ? String(node.cost.monthly) : ''}
							/>
							<Button size="sm" variant="outline" type="submit">Save cost</Button>
						</div>
						<Field.Description>Leave empty to use the provider's list price.</Field.Description>
					</Field.Field>
				</form>
			</Tabs.Content>
		{/if}

		{@render extraPanels?.()}
	</div>
</Tabs.Root>
