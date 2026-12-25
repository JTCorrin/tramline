<script lang="ts">
	import DocsLink from '#lib/components/docs/docs-link.svelte';
	import { untrack } from 'svelte';
	import { page } from '$app/state';
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { reportError } from '#lib/forms.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type { CloudflareZone, NodeSummary, PublicAccess } from '@tramline/contracts';
	import { toast } from 'svelte-sonner';

	let {
		open = $bindable(false),
		nodes,
		oncreated
	}: {
		open?: boolean;
		nodes: NodeSummary[];
		oncreated: (access: PublicAccess) => void;
	} = $props();

	const HAND = 'hand';
	const canRun = (n: NodeSummary) => n.features.includes('tunnel');
	const cantRun = (n: NodeSummary) =>
		canRun(n) ? '' : n.lastSeenAt ? ' (agent too old)' : ' (agent not connected yet)';
	const nodeLabel = (id: string) =>
		id === HAND ? 'I’ll run it myself' : (nodes.find((n) => n.id === id)?.name ?? id);

	let busy = $state(false);
	let apiToken = $state('');
	let zones = $state<CloudflareZone[] | null>(null);
	let zoneId = $state('');
	let subdomain = $state('tramline');
	let originUrl = $state('');
	let nodeId = $state(HAND);
	const zone = $derived(zones?.find((z) => z.id === zoneId));

	// only on opening: the page refreshes its props while the dialog is open, and reading them
	// here would reset the form (and what was typed into it) on every refresh
	$effect(() => {
		if (!open) return;
		untrack(() => {
			apiToken = '';
			zones = null;
			zoneId = '';
			subdomain = 'tramline';
			originUrl = page.url.origin;
			nodeId =
				(
					nodes.find((n) => n.name === 'local' && n.status === 'online' && canRun(n)) ??
					nodes.find((n) => n.status === 'online' && canRun(n))
				)?.id ?? HAND;
		});
	});

	async function findZones(event: SubmitEvent) {
		event.preventDefault();
		busy = true;
		try {
			zones = await api().publicAccess.cloudflareZones({ apiToken: apiToken.trim() });
			zoneId = zones[0]!.id;
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}

	async function create(event: SubmitEvent) {
		event.preventDefault();
		busy = true;
		try {
			const updated = await api().publicAccess.createTunnel({
				apiToken: apiToken.trim(),
				zoneId,
				subdomain: subdomain.trim(),
				originUrl: originUrl.trim(),
				nodeId: nodeId === HAND ? null : nodeId
			});
			apiToken = '';
			zones = null;
			open = false;
			oncreated(updated);
			toast.success(`Created the tunnel: new nodes connect to ${updated.agentUrl}`);
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg" data-testid="tunnel-setup-dialog">
		<Dialog.Header>
			<Dialog.Title>Set up Public Access Tunnel</Dialog.Title>
			<Dialog.Description>
				Give remote providers and cloud machines a secure Cloudflare address to reach this install
				without opening any ports. The tunnel carries only what agents need, not this dashboard.
				<DocsLink page="public-access">Step by step</DocsLink>
			</Dialog.Description>
		</Dialog.Header>

		{#if !zones}
			<form class="space-y-4 pt-2" onsubmit={findZones}>
				<Field.Field>
					<Field.Label for="dialog-cf-token">Cloudflare API token</Field.Label>
					<Input
						id="dialog-cf-token"
						type="password"
						autocomplete="off"
						bind:value={apiToken}
						required
					/>
					<Field.Description>
						A custom token with <strong>Account → Cloudflare Tunnel: Edit</strong> and
						<strong>Zone → DNS: Edit</strong> on the domain to use. Tramline keeps it encrypted, to change
						or remove the tunnel later.
					</Field.Description>
				</Field.Field>
				<Dialog.Footer>
					<Button variant="ghost" type="button" onclick={() => (open = false)}>Cancel</Button>
					<Button type="submit" disabled={busy}>
						{#if busy}<Loader2Icon class="size-4 animate-spin" />{/if}
						Next
					</Button>
				</Dialog.Footer>
			</form>
		{:else}
			<form class="space-y-4 pt-2" onsubmit={create}>
				<Field.Field>
					<Field.Label for="dialog-cf-host">Address</Field.Label>
					<div class="flex items-center gap-1.5">
						<Input
							id="dialog-cf-host"
							class="w-36"
							bind:value={subdomain}
							placeholder="tramline"
							aria-label="Subdomain"
						/>
						<span>.</span>
						<Select.Root type="single" bind:value={zoneId}>
							<Select.Trigger class="flex-1" aria-label="Domain">{zone?.name}</Select.Trigger>
							<Select.Content>
								{#each zones as z (z.id)}
									<Select.Item value={z.id}>{z.name}</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
					</div>
				</Field.Field>
				<Field.Field>
					<Field.Label for="dialog-cf-origin">Tramline’s address for the connector</Field.Label>
					<Input id="dialog-cf-origin" class="font-mono text-xs" bind:value={originUrl} required />
					<Field.Description>
						Where the connector reaches this install from the node it runs on, which shares that
						machine’s network, e.g. http://localhost:3000.
					</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="dialog-cf-node">Run the connector on</Field.Label>
					<Select.Root type="single" bind:value={nodeId}>
						<Select.Trigger id="dialog-cf-node" class="w-full" aria-label="Connector node">
							{nodeLabel(nodeId)}
						</Select.Trigger>
						<Select.Content>
							{#each nodes as n (n.id)}
								<Select.Item value={n.id} disabled={!canRun(n)}>{n.name}{cantRun(n)}</Select.Item>
							{/each}
							<Select.Item value={HAND}>{nodeLabel(HAND)}</Select.Item>
						</Select.Content>
					</Select.Root>
					<Field.Description data-testid="connector-help">
						{#if nodeId === HAND}
							Tramline shows a command for <code>cloudflared</code> that you run yourself, on any machine
							that can reach this install.
						{:else}
							Tramline runs the connector on this node and keeps it up to date. Services published
							through the tunnel are served from this node.
						{/if}
						{#if !nodes.some(canRun)}
							No node can run it yet: a node's agent has to connect first. On a new install, the
							<code>local</code> node's agent connects within a minute.
						{/if}
					</Field.Description>
				</Field.Field>
				<Dialog.Footer>
					<Button variant="ghost" type="button" onclick={() => (zones = null)}>Back</Button>
					<Button type="submit" disabled={busy}>
						{#if busy}<Loader2Icon class="size-4 animate-spin" />{/if}
						Create tunnel
					</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
