<script lang="ts">
	import { api } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { reportError } from '#lib/forms.js';
	import { formatBytes, formatMb } from '#lib/format.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type { MovePlan, MovePlanItem, NodeSummary } from '@tramline/contracts';
	import { toast } from 'svelte-sonner';
	import { untrack } from 'svelte';

	/**
	 * Moves services off a node to another, data included; or, as `drain`,
	 * drains it and can move what draining leaves behind.
	 */
	let {
		open = $bindable(false),
		node,
		mode = 'move',
		ondone
	}: {
		open?: boolean;
		node: Pick<NodeSummary, 'id' | 'name'>;
		mode?: 'move' | 'drain';
		/** After something started: the node's moves are worth showing. */
		ondone: () => void;
	} = $props();

	let nodes = $state<NodeSummary[]>([]);
	let to = $state('');
	/** Every service on the node, and what moving each involves. */
	let plan = $state<MovePlan | null>(null);
	/** What stands in the way of moving the ones picked together (room on the target, say). */
	let check = $state<MovePlan | null>(null);
	let planning = $state(false);
	let checking = $state(false);
	let busy = $state(false);
	let picked = $state<string[]>([]);
	let alsoMove = $state(false);

	const targets = $derived(
		nodes.filter((n) => n.id !== node.id && n.status === 'online' && !n.draining)
	);
	const key = (s: Pick<MovePlanItem, 'serviceId' | 'environmentId'>) =>
		`${s.serviceId}:${s.environmentId}`;
	const movable = $derived(plan?.services.filter((s) => !s.problems.length) ?? []);
	const chosen = $derived(movable.filter((s) => picked.includes(key(s))));
	const allPicked = $derived(!!movable.length && chosen.length === movable.length);

	const downtime = (seconds: number) =>
		seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;

	// loads the nodes each time it opens
	$effect(() => {
		if (!open) return;
		untrack(() => {
			plan = null;
			check = null;
			picked = [];
			alsoMove = false;
			void api()
				.nodes.getAll()
				.then((all) => {
					nodes = all;
					if (!targets.some((t) => t.id === to)) to = targets[0]?.id ?? '';
				})
				.catch(reportError);
		});
	});

	// what moving there involves, asked again for each target
	$effect(() => {
		const target = to;
		if (!open || !target || mode !== 'move') return;
		let current = true;
		planning = true;
		api()
			.nodes.move(node.id, { to: target, dryRun: true })
			.then((result) => {
				if (!current) return;
				plan = result;
				picked = result.services.filter((s) => !s.problems.length).map(key);
			})
			.catch((error) => current && reportError(error))
			.finally(() => current && (planning = false));
		return () => {
			current = false;
		};
	});

	// the target's room is for the services picked, so it's checked again as they change
	const chosenKeys = $derived(chosen.map(key).join(','));
	$effect(() => {
		const keys = chosenKeys;
		const target = to;
		check = null;
		if (!open || !target || mode !== 'move' || !keys) return;
		let current = true;
		checking = true;
		const timer = setTimeout(() => {
			api()
				.nodes.move(node.id, {
					to: target,
					dryRun: true,
					services: keys.split(',').map((k) => {
						const [serviceId, environmentId] = k.split(':');
						return { serviceId: serviceId!, environmentId: environmentId! };
					})
				})
				.then((result) => current && (check = result))
				.catch((error) => current && reportError(error))
				.finally(() => current && (checking = false));
		}, 250);
		return () => {
			current = false;
			clearTimeout(timer);
		};
	});
	const problems = $derived(check ? check.problems : (plan?.problems ?? []));

	function toggleAll(checked: boolean) {
		picked = checked ? movable.map(key) : [];
	}

	function toggle(item: MovePlanItem, checked: boolean) {
		const k = key(item);
		picked = checked ? [...picked, k] : picked.filter((p) => p !== k);
	}

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		busy = true;
		try {
			if (mode === 'drain') {
				const result = await api().nodes.drain(
					node.id,
					alsoMove && to ? { moveTo: to } : undefined
				);
				const kept = result.kept.map((k) => k.service).join(', ');
				const moving = result.moves?.length ?? 0;
				toast.success(
					`Moving ${result.moved} deployment${result.moved === 1 ? '' : 's'} off ${node.name}` +
						(moving ? `, and ${moving} service${moving === 1 ? '' : 's'} with data or a pin` : '') +
						(kept && !moving ? `. Staying: ${kept} (data or pin on this node)` : '')
				);
				if (result.problems?.length) toast.warning(result.problems.join('\n'));
			} else {
				const result = await api().nodes.move(node.id, {
					to,
					services: chosen.map((s) => ({
						serviceId: s.serviceId,
						environmentId: s.environmentId
					}))
				});
				const problems = [
					...result.problems,
					...result.services.flatMap((s) => s.problems.map((p) => `${s.service}: ${p}`))
				];
				if (problems.length) {
					plan = result;
					toast.error(problems.join('\n'));
					return;
				}
				toast.success(
					`Moving ${result.moves.length} service${result.moves.length === 1 ? '' : 's'} to ${result.to.name}`
				);
			}
			open = false;
			ondone();
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content
		class="max-h-[90svh] overflow-y-auto sm:max-w-xl"
		data-testid="move-services-dialog"
	>
		<Dialog.Header>
			<Dialog.Title>
				{mode === 'drain' ? `Drain ${node.name}?` : `Move services off ${node.name}`}
			</Dialog.Title>
			<Dialog.Description>
				{#if mode === 'drain'}
					It takes no new work, and its services without data move to other nodes with no downtime.
					Services with data, or pinned to it, stay unless you move them too.
				{:else}
					Services without data move with no downtime. Services with data stop while it's copied to
					the other node; if anything goes wrong they start again here. {node.name} keeps its copy of
					the data for a day.
				{/if}
			</Dialog.Description>
		</Dialog.Header>

		<form class="space-y-4 pt-2" onsubmit={submit}>
			{#if mode === 'drain'}
				<label class="flex items-center gap-2 text-sm">
					<Switch
						bind:checked={alsoMove}
						disabled={!targets.length}
						aria-label="Also move services with data"
					/>
					Also move services with data, and pinned ones, to…
				</label>
			{/if}

			{#if mode === 'move' || alsoMove}
				<Field.Field>
					<Field.Label for="move-to">To</Field.Label>
					{#if targets.length}
						<Select.Root type="single" value={to} onValueChange={(value) => (to = value)}>
							<Select.Trigger id="move-to" class="w-full" aria-label="Move to">
								{targets.find((t) => t.id === to)?.name ?? 'Choose…'}
							</Select.Trigger>
							<Select.Content>
								{#each targets as option (option.id)}
									<Select.Item value={option.id}>{option.name}</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
					{:else}
						<Field.Description>There's no other node online to move to.</Field.Description>
					{/if}
				</Field.Field>
			{/if}

			{#if mode === 'move' && to}
				{#if planning && !plan}
					<p class="flex items-center gap-2 text-sm text-muted-foreground">
						<Loader2Icon class="size-4 animate-spin" /> Checking {node.name}…
					</p>
				{:else if plan}
					{#if problems.length}
						<ul class="space-y-1 text-sm text-destructive" data-testid="move-problems">
							{#each problems as problem (problem)}<li>{problem}</li>{/each}
						</ul>
					{/if}
					{#if plan.services.length}
						<div class="rounded-md border" data-testid="move-services">
							<label class="flex items-center gap-2 border-b px-3 py-2 text-sm font-medium">
								<input
									type="checkbox"
									class="size-4 accent-primary"
									checked={allPicked}
									disabled={!movable.length}
									onchange={(e) => toggleAll(e.currentTarget.checked)}
								/>
								Select all
							</label>
							<ul class="divide-y">
								{#each plan.services as item (key(item))}
									<li class="px-3 py-2 text-sm">
										<label class="flex items-start gap-2">
											<input
												type="checkbox"
												class="mt-0.5 size-4 accent-primary"
												aria-label={`Move ${item.service} (${item.environment})`}
												checked={picked.includes(key(item))}
												disabled={!!item.problems.length}
												onchange={(e) => toggle(item, e.currentTarget.checked)}
											/>
											<span class="flex-1">
												<span class="font-medium">{item.service}</span>
												<span class="text-muted-foreground">
													· {item.project} / {item.environment}</span
												>
												<span class="block text-xs text-muted-foreground">
													{#if item.kind === 'stateless'}
														No data: no downtime
													{:else}
														Data{item.bytes !== null ? ` (about ${formatBytes(item.bytes)})` : ''}:
														down {item.downtimeSeconds !== null
															? `about ${downtime(item.downtimeSeconds)}`
															: 'while it copies'}
													{/if}
													· {formatMb(item.memoryMb)}, {item.cpus} CPU
												</span>
												{#each item.problems as problem (problem)}
													<span class="block text-xs text-destructive">{problem}</span>
												{/each}
											</span>
											<Badge variant="secondary"
												>{item.kind === 'data' ? 'Data' : 'Stateless'}</Badge
											>
										</label>
									</li>
								{/each}
							</ul>
						</div>
					{/if}
				{/if}
			{/if}

			<Dialog.Footer>
				<Button variant="ghost" type="button" onclick={() => (open = false)}>Cancel</Button>
				{#if mode === 'drain'}
					<Button type="submit" disabled={busy || (alsoMove && !to)}>
						{#if busy}<Loader2Icon class="size-4 animate-spin" />{/if}
						Drain
					</Button>
				{:else}
					<Button
						type="submit"
						disabled={busy || planning || checking || !chosen.length || !!problems.length}
					>
						{#if busy}<Loader2Icon class="size-4 animate-spin" />{/if}
						Move {chosen.length || ''}
						{chosen.length === 1 ? 'service' : 'services'}
					</Button>
				{/if}
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
