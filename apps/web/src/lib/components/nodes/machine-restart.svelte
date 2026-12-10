<script lang="ts" module>
	import { api } from '#lib/api.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import type { NodeSummary } from '@tramline/contracts';

	/**
	 * A restart or resize under way: asked of the provider, or waiting for the
	 * machine to come back.
	 */
	export const restarting = (node: NodeSummary) =>
		node.machineAction?.state === 'working' || node.machineAction?.state === 'waiting';

	/** What the node's badge says while that's under way. */
	export const machineBadge = (node: NodeSummary) =>
		node.machineAction?.kind === 'resize' ? 'Changing size' : 'Restarting';

	/** Asks first, then restarts the node's machine through its provider. */
	export async function restartMachine(node: NodeSummary, onupdated: (node: NodeSummary) => void) {
		const provider = node.account?.name ?? 'Its provider';
		if (
			!(await confirmAction({
				title: `Restart ${node.name}?`,
				description: `${provider} restarts the machine, as a reset button would, without waiting for it to shut down. Its services are down for a minute or two, then come back by themselves.`,
				confirmLabel: 'Restart'
			}))
		)
			return;
		try {
			onupdated(await api().nodes.restart(node.id));
		} catch (error) {
			reportError(error);
		}
	}
</script>

<script lang="ts">
	import { Button } from '#lib/components/ui/button/index.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';

	let {
		node,
		canManage,
		onupdated
	}: {
		node: NodeSummary;
		canManage: boolean;
		onupdated: (node: NodeSummary) => void;
	} = $props();

	const action = $derived(node.machineAction);
</script>

{#if action && restarting(node)}
	<p class="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="machine-action">
		<Loader2Icon class="size-3 animate-spin" />
		{#if action.kind === 'resize'}
			{action.state === 'working'
				? `Asking ${node.account?.name ?? 'the provider'} to change the machine's size to ${action.offer}…`
				: `Now ${action.offer}: waiting for ${node.name} to come back…`}
		{:else}
			{action.state === 'working'
				? `Asking ${node.account?.name ?? 'the provider'} to restart the machine…`
				: `Restarting: waiting for ${node.name} to come back…`}
		{/if}
	</p>
{:else if action?.state === 'failed'}
	<p class="text-xs text-red-400" data-testid="machine-action">
		{action.kind === 'resize' ? 'Changing size failed' : 'Restart failed'}: {action.error}
	</p>
{/if}

{#if canManage && node.restart === 'managed' && node.status === 'offline' && !restarting(node)}
	<div
		class="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs"
		data-testid="offline-restart"
	>
		<p class="min-w-0 flex-1 text-amber-600 dark:text-amber-400">
			{node.name} isn't answering. If it ran out of memory or hung, restarting its machine usually brings
			it back.
		</p>
		<Button size="sm" variant="outline" onclick={() => restartMachine(node, onupdated)}>
			Restart machine
		</Button>
	</div>
{/if}
