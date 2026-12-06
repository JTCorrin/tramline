<script lang="ts">
	import { api } from '#lib/api.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import { timeAgo } from '#lib/format.js';
	import { dearestHourly, formatMemory, sizeNames } from '#lib/offers.js';
	import type { NodePool, UpdateNodePool } from '@tramline/contracts';

	let {
		pool,
		canManage,
		onupdated,
		onremoved,
		onrefresh
	}: {
		pool: NodePool;
		canManage: boolean;
		onupdated: (pool: NodePool) => void;
		onremoved: (poolId: string, remaining: NodePool | null) => void;
		onrefresh: () => Promise<void>;
	} = $props();

	const HOURS_PER_MONTH = 730;
	const money = (n: number) => `$${n.toFixed(2)}`;
	const perMonth = (h: number | null, machines: number) =>
		h === null ? null : h * HOURS_PER_MONTH * machines;
	const number = (event: Event) => Number((event.currentTarget as HTMLInputElement).value);

	function costLine(machines: number, h: number | null, cap: number | null) {
		const max = perMonth(h, machines);
		if (max === null) return `up to ${machines} machine${machines === 1 ? '' : 's'}`;
		const limit = cap !== null && cap < max ? ` (capped at ${money(cap)})` : '';
		const dearest = pool.sizes.length > 1 ? ' if all are its dearest size' : '';
		return `up to ${machines} machine${machines === 1 ? '' : 's'}, about ${money(max)} a month${dearest}${limit}`;
	}

	async function change(input: UpdateNodePool) {
		const max = input.maxNodes ?? pool.maxNodes;
		const cap = input.monthlyCap !== undefined ? input.monthlyCap : pool.monthlyCap;
		const costlier =
			max > pool.maxNodes ||
			(cap === null && pool.monthlyCap !== null) ||
			(cap ?? 0) > (pool.monthlyCap ?? Infinity);
		if (
			costlier &&
			!(await confirmAction({
				title: `Raise limit for ${pool.name}?`,
				description: `${pool.name} can now grow to ${costLine(max, dearestHourly(pool.sizes), cap)}.`,
				confirmLabel: 'Update limit'
			}))
		) {
			await onrefresh();
			return;
		}
		try {
			onupdated(await api().pools.update(pool.id, input));
		} catch (error) {
			reportError(error);
			await onrefresh();
		}
	}

	async function remove() {
		const machines = pool.nodes.length + pool.provisioning;
		if (
			!(await confirmAction({
				title: `Remove ${pool.name}?`,
				description: machines
					? `Its ${machines} machine${machines === 1 ? ' is' : 's are'} drained and destroyed; deployments on them move to other nodes.`
					: `This pool will be deleted.`,
				confirmLabel: 'Remove',
				destructive: true
			}))
		)
			return;
		try {
			const left = await api().pools.remove(pool.id);
			onremoved(pool.id, left ?? null);
		} catch (error) {
			reportError(error);
		}
	}

	const describe = (o: NodePool['offer']) =>
		[
			o.name,
			`${o.vcpus} vCPU`,
			formatMemory(o.memoryMb),
			o.hourly !== null ? `$${o.hourly.toFixed(3)}/h` : null
		]
			.filter(Boolean)
			.join(' · ');
</script>

<div class="space-y-4 overflow-y-auto p-4 text-sm" data-testid="pool-inspector">
	<div class="flex flex-wrap items-center gap-2">
		<span class="text-xs text-muted-foreground">
			{pool.account.name} · {pool.region} · {pool.sizes.length > 1
				? sizeNames(pool.sizes)
				: describe(pool.offer)}
		</span>
		{#if pool.spot}<Badge variant="outline">Spot</Badge>{/if}
		{#if pool.removing}<Badge variant="secondary">Removing</Badge>{/if}
		{#if pool.orphaned}<Badge variant="secondary">Environment deleted</Badge>{/if}
	</div>

	<div class="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground">
		<div>
			{pool.nodes.length} running{pool.provisioning ? `, ${pool.provisioning} starting` : ''}
			{#if pool.monthly}· {money(pool.monthly.now)}/month now{/if}
		</div>
		<div class="mt-1">
			{pool.environment
				? `For ${pool.environment.project} / ${pool.environment.name} only`
				: pool.orphaned
					? 'Its environment was deleted, so it takes no new work and shrinks to nothing'
					: 'For every environment'}
			{#if pool.nodes.length}· {pool.nodes
					.map((n) => (pool.sizes.length > 1 && n.size ? `${n.name} (${n.size})` : n.name))
					.join(', ')}{/if}
		</div>
	</div>

	{#if pool.error}
		<p
			class="rounded-lg border border-red-500/40 bg-red-500/5 p-3 text-xs text-red-400"
			data-testid="pool-error"
		>
			{pool.error}{pool.errorAt ? ` (${timeAgo(pool.errorAt)})` : ''}
		</p>
	{:else if pool.activity}
		<p class="text-xs text-muted-foreground">
			{pool.activity}{pool.activityAt ? ` (${timeAgo(pool.activityAt)})` : ''}
		</p>
	{/if}

	{#if canManage && !pool.removing}
		<div class="grid grid-cols-2 gap-3">
			<Field.Field>
				<Field.Label for="inspector-min-{pool.id}">Minimum</Field.Label>
				<Input
					id="inspector-min-{pool.id}"
					type="number"
					min="0"
					max="50"
					value={pool.minNodes}
					onchange={(e) => change({ minNodes: number(e) })}
				/>
			</Field.Field>
			<Field.Field>
				<Field.Label for="inspector-max-{pool.id}">Maximum</Field.Label>
				<Input
					id="inspector-max-{pool.id}"
					type="number"
					min="0"
					max="50"
					value={pool.maxNodes}
					onchange={(e) => change({ maxNodes: number(e) })}
				/>
			</Field.Field>
			<Field.Field>
				<Field.Label for="inspector-idle-{pool.id}">Idle minutes</Field.Label>
				<Input
					id="inspector-idle-{pool.id}"
					type="number"
					min="5"
					value={pool.idleMinutes}
					onchange={(e) => change({ idleMinutes: number(e) })}
				/>
			</Field.Field>
			<Field.Field>
				<Field.Label for="inspector-cap-{pool.id}">Monthly cap ($)</Field.Label>
				<Input
					id="inspector-cap-{pool.id}"
					type="number"
					min="1"
					placeholder="None"
					value={pool.monthlyCap ?? ''}
					onchange={(e) => change({ monthlyCap: number(e) || null })}
				/>
			</Field.Field>
		</div>

		<div class="border-t pt-4">
			<Button size="sm" variant="destructive" onclick={remove}>Remove pool</Button>
		</div>
	{/if}
</div>
