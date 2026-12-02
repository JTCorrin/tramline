<script lang="ts">
	import { api } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { reportError } from '#lib/forms.js';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import type { NodeSummary, PublicAccess, PublicTunnel } from '@tramline/contracts';
	import { toast } from 'svelte-sonner';

	let {
		tunnel,
		nodes,
		canManage,
		onupdated,
		onremove,
		onaddProvider
	}: {
		tunnel: PublicTunnel;
		nodes: NodeSummary[];
		canManage: boolean;
		onupdated: (access: PublicAccess) => void;
		onremove: () => Promise<void>;
		onaddProvider: () => void;
	} = $props();

	const HAND = 'hand';
	const canRun = (n: NodeSummary) => n.features.includes('tunnel');
	const cantRun = (n: NodeSummary) =>
		canRun(n) ? '' : n.lastSeenAt ? ' (agent too old)' : ' (agent not connected yet)';
	const nodeLabel = (id: string) =>
		id === HAND ? 'I’ll run it myself' : (nodes.find((n) => n.id === id)?.name ?? id);

	let busy = $state(false);
	let connector = $state<string | null>(null);

	const STATUS: Record<
		string,
		{ label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }
	> = {
		healthy: { label: 'Connected', variant: 'default' },
		degraded: { label: 'Degraded', variant: 'secondary' },
		down: { label: 'Down', variant: 'destructive' },
		inactive: { label: 'Waiting for the connector', variant: 'outline' },
		unknown: { label: 'Status unknown', variant: 'outline' }
	};
	const status = $derived(STATUS[tunnel.status] ?? STATUS.unknown!);

	async function move(value: string) {
		try {
			onupdated(await api().publicAccess.updateTunnel({ nodeId: value === HAND ? null : value }));
			connector = null;
		} catch (error) {
			reportError(error);
		}
	}

	async function saveOrigin(event: SubmitEvent) {
		event.preventDefault();
		const value = String(new FormData(event.currentTarget as HTMLFormElement).get('origin') ?? '');
		try {
			onupdated(await api().publicAccess.updateTunnel({ originUrl: value.trim() }));
			toast.success('Saved');
		} catch (error) {
			reportError(error);
		}
	}

	async function showConnector() {
		try {
			connector = (await api().publicAccess.connector()).command;
		} catch (error) {
			reportError(error);
		}
	}

	async function handleRemove() {
		busy = true;
		try {
			await onremove();
			connector = null;
		} finally {
			busy = false;
		}
	}
</script>

<div class="space-y-5 overflow-y-auto p-4 text-sm" data-testid="tunnel-inspector">
	<div class="flex flex-wrap items-center gap-2">
		<code class="rounded bg-muted px-2 py-0.5 font-mono text-xs">{tunnel.hostname}</code>
		<Badge variant={status.variant} data-testid="inspector-tunnel-status">{status.label}</Badge>
	</div>

	<p class="text-xs text-muted-foreground">
		New nodes connect to <code class="font-mono">https://{tunnel.hostname}</code>. The tunnel only
		carries agent traffic and published service domains — not this dashboard.
	</p>

	{#if tunnel.connectorProblem}
		<p
			class="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs"
			data-testid="connector-problem"
		>
			{tunnel.connectorProblem}
		</p>
	{/if}

	{#if canManage}
		<div class="flex flex-wrap gap-2">
			<Button size="sm" variant="outline" onclick={onaddProvider}>
				<PlusIcon class="size-3.5" /> Add compute provider
			</Button>
		</div>

		<Field.Field>
			<Field.Label>Connector runs on</Field.Label>
			<Select.Root type="single" value={tunnel.nodeId ?? HAND} onValueChange={move}>
				<Select.Trigger class="w-full" aria-label="Connector node">
					{tunnel.nodeId ? (tunnel.nodeName ?? tunnel.nodeId) : nodeLabel(HAND)}
				</Select.Trigger>
				<Select.Content>
					{#each nodes as n (n.id)}
						<Select.Item value={n.id} disabled={!canRun(n)}>{n.name}{cantRun(n)}</Select.Item>
					{/each}
					<Select.Item value={HAND}>{nodeLabel(HAND)}</Select.Item>
				</Select.Content>
			</Select.Root>
		</Field.Field>

		<form class="space-y-2" onsubmit={saveOrigin}>
			<Field.Field>
				<Field.Label for="inspector-tunnel-origin">Tramline’s address for the connector</Field.Label
				>
				<div class="flex gap-2">
					<Input
						id="inspector-tunnel-origin"
						name="origin"
						class="font-mono text-xs"
						value={tunnel.originUrl}
					/>
					<Button size="sm" variant="outline" type="submit">Save</Button>
				</div>
			</Field.Field>
		</form>

		{#if !tunnel.nodeId}
			{#if connector}
				<div class="space-y-1.5">
					<p class="text-xs text-muted-foreground">
						Run this on a machine that can reach {tunnel.originUrl}. It holds the tunnel’s secret.
					</p>
					<code
						class="block rounded bg-muted p-2.5 font-mono text-xs break-all"
						data-testid="tunnel-connector"
					>
						{connector}
					</code>
				</div>
			{:else}
				<Button size="sm" variant="outline" onclick={showConnector}>Show connector command</Button>
			{/if}
		{/if}

		<div class="border-t pt-4">
			<Button size="sm" variant="destructive" disabled={busy} onclick={handleRemove}>
				Remove tunnel
			</Button>
		</div>
	{/if}
</div>
