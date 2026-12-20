<script lang="ts">
	import { api } from '#lib/api.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import type { NodeSummary } from '@tramline/contracts';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';

	let {
		node,
		canManage,
		onupdated
	}: {
		node: NodeSummary;
		canManage: boolean;
		onupdated: (node: NodeSummary) => void;
	} = $props();

	const pending = $derived(node.unconfirmed);
	const size = $derived(
		pending && pending.cpus !== null
			? `${pending.cpus} CPUs, ${Math.round((pending.memoryMb ?? 0) / 1024)} GB of memory${pending.gpus ? ` and ${pending.gpus} GPUs` : ''}`
			: null
	);

	async function confirm() {
		if (
			!(await confirmAction({
				title: `Believe ${node.name}'s agent?`,
				description: pending?.meshKey
					? `Its new WireGuard key replaces the old one, so other nodes reach it with the new key. Only do this if you reinstalled its agent.`
					: `Tramline places workloads on it as a machine with ${size}. Only do this if you upgraded the machine.`,
				confirmLabel: 'Confirm'
			}))
		)
			return;
		try {
			onupdated(await api().nodes.confirm(node.id));
		} catch (error) {
			reportError(error);
		}
	}
</script>

{#if pending}
	<div
		class="flex flex-wrap items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs"
		data-testid="unconfirmed-hello"
	>
		<ShieldAlertIcon class="mt-0.5 size-4 shrink-0 text-amber-500" />
		<div class="min-w-0 flex-1 space-y-1 text-amber-600 dark:text-amber-400">
			{#if pending.meshKey}
				<p>
					Its agent sent a new WireGuard key. The mesh still uses the old one, so the node may be
					cut off from the others.
				</p>
			{/if}
			{#if size}
				<p>
					Its agent says the machine has {size}, more than it had. Tramline still places workloads
					as if it had what it had.
				</p>
			{/if}
			<p class="text-muted-foreground">
				If you didn't reinstall its agent or upgrade the machine, someone may have its node token:
				remove the node and add it again.
			</p>
		</div>
		{#if canManage}
			<Button size="sm" variant="outline" class="h-7 text-xs" onclick={confirm}>Confirm…</Button>
		{/if}
	</div>
{/if}
