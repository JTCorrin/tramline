<script lang="ts">
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import { resolveConfirm, subscribeConfirm, type ActiveConfirm } from '#lib/confirm.js';

	let current = $state<ActiveConfirm | null>(null);

	$effect(() => subscribeConfirm((next) => (current = next)));
</script>

<AlertDialog.Root
	open={current !== null}
	onOpenChange={(open) => {
		if (!open && current) resolveConfirm(current.id, false);
	}}
>
	<AlertDialog.Content>
		{#if current}
			{@const active = current}
			<AlertDialog.Header>
				<AlertDialog.Title>{active.title}</AlertDialog.Title>
				<AlertDialog.Description>{active.description}</AlertDialog.Description>
			</AlertDialog.Header>
			<AlertDialog.Footer>
				<AlertDialog.Cancel onclick={() => resolveConfirm(active.id, false)}>
					{active.cancelLabel ?? 'Cancel'}
				</AlertDialog.Cancel>
				<AlertDialog.Action
					variant={active.destructive ? 'destructive' : 'default'}
					onclick={() => resolveConfirm(active.id, true)}
				>
					{active.confirmLabel ?? 'Continue'}
				</AlertDialog.Action>
			</AlertDialog.Footer>
		{/if}
	</AlertDialog.Content>
</AlertDialog.Root>
