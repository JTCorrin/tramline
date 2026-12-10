<script lang="ts">
	import { api } from '#lib/api.js';
	import { reportError } from '#lib/forms.js';
	import { formatBytes, money, timeAgo } from '#lib/format.js';
	import { cn } from '#lib/utils.js';
	import { BUCKET_KEY_VARIABLES, BUCKET_VARIABLES, type BucketInfo } from '@tramline/contracts';

	/** A bucket service in one environment: where its bucket is, what it holds, and who has keys. */
	let {
		serviceId,
		serviceName,
		environmentId,
		version
	}: { serviceId: string; serviceName: string; environmentId: string; version: number } = $props();

	const client = api();
	let info = $state<BucketInfo | null>(null);

	$effect(() => {
		void version;
		client.services.bucket(serviceId, environmentId).then((b) => (info = b), reportError);
	});

	const STATUS: Record<BucketInfo['status'], { label: string; style: string }> = {
		'not-deployed': { label: 'Not deployed here yet', style: 'text-muted-foreground' },
		creating: { label: 'Being made', style: 'text-sky-600 dark:text-sky-400' },
		ready: { label: 'Ready', style: 'text-emerald-600 dark:text-emerald-400' },
		failed: { label: 'Failed', style: 'text-destructive' },
		deleting: { label: 'Being deleted', style: 'text-muted-foreground' }
	};
	const KEY_STATUS: Record<BucketInfo['keys'][number]['status'], string> = {
		pending: 'Being made',
		active: 'Active',
		revoking: 'Being revoked',
		failed: 'Failed'
	};
	const KEY_SCOPE: Record<BucketInfo['keyScope'], string> = {
		service: 'Each service has a key of its own, which reaches this bucket only.',
		bucket:
			'Shared: the services below use one key, since the provider allows only a few per bucket. It reaches this bucket only, and is revoked once none of them uses it.',
		account:
			"Shared: the services below use the account's one key, which reaches every bucket on the account. The provider can't make keys limited to a bucket."
	};
	const references = [...BUCKET_VARIABLES, ...BUCKET_KEY_VARIABLES];
	/** A per-unit price, e.g. $0.023 or $0.0064: three significant figures. */
	const rate = (n: number) => `$${Number(n.toPrecision(3))}`;
	/** 1000 GB as 1 TB, 1024 GiB as 1 TiB. */
	const amount = (units: number, unit: 'GB' | 'GiB') => {
		const step = unit === 'GB' ? 1000 : 1024;
		return units >= step && units % step === 0
			? `${units / step} ${unit === 'GB' ? 'TB' : 'TiB'}`
			: `${units} ${unit}`;
	};
	const example = $derived(`\${{${serviceName}.S3_BUCKET}}`);
</script>

{#if info}
	<div class="space-y-6 text-sm">
		<section class="space-y-2">
			<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Bucket</h3>
			<dl class="grid grid-cols-[8rem_1fr] gap-x-4 gap-y-1.5">
				<dt class="text-muted-foreground">Status</dt>
				<dd class={STATUS[info.status].style}>
					{STATUS[info.status].label}{info.error ? `: ${info.error}` : ''}
				</dd>
				<dt class="text-muted-foreground">Name</dt>
				<dd class="font-mono text-xs break-all">{info.name}</dd>
				<dt class="text-muted-foreground">Lives on</dt>
				<dd>
					{#if info.location.kind === 'self-hosted'}
						This install's nodes (Garage)
					{:else}
						{info.location.accountName ?? 'A removed account'} ({info.location.adapter}), {info
							.location.region}
					{/if}
				</dd>
				<dt class="text-muted-foreground">Endpoint</dt>
				<dd class="font-mono text-xs break-all">{info.endpoint}</dd>
				<dt class="text-muted-foreground">Region</dt>
				<dd class="font-mono text-xs">{info.region}</dd>
				<dt class="text-muted-foreground">Holds</dt>
				<dd>
					{#if info.objects === null}
						Not counted yet
					{:else}
						{info.objects} object{info.objects === 1 ? '' : 's'}{info.bytes !== null
							? `, about ${formatBytes(info.bytes)}`
							: ''}
						{#if info.usageAt}
							<span class="text-muted-foreground">· {timeAgo(info.usageAt)}</span>
						{/if}
					{/if}
				</dd>
			</dl>
		</section>

		<section class="space-y-2" data-testid="bucket-cost">
			<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Cost</h3>
			{#if info.location.kind === 'self-hosted'}
				<p class="text-muted-foreground">
					Nothing beyond its node: Garage's part of the node it runs on is counted with the
					environment's services, like any other container.
				</p>
			{:else if !info.cost}
				<p class="text-muted-foreground">
					Not known yet: the provider's prices are looked up once it's made.
				</p>
			{:else}
				{@const cost = info.cost}
				<p>
					<span class="text-base font-medium tabular-nums">≈ {money(cost.monthly)}/mo</span>
					<span class="text-muted-foreground">
						for what it holds now{cost.estimate ? ', estimated' : ''}
					</span>
				</p>
				<ul class="list-disc space-y-1 pl-5 text-muted-foreground">
					{#if cost.base?.per === 'bucket'}
						<li>
							{money(cost.base.monthly)} a month for the bucket, with {amount(
								cost.base.includedUnits,
								cost.unit
							)} stored and {amount(cost.base.includedEgressUnits, cost.unit)} out included.
						</li>
					{:else if cost.base}
						<li>
							{money(cost.base.monthly)} a month for the account, with {amount(
								cost.base.includedUnits,
								cost.unit
							)} stored and {amount(cost.base.includedEgressUnits, cost.unit)} out included across its
							buckets{cost.base.sharedBy > 1
								? `, split between the ${cost.base.sharedBy} Tramline has there`
								: ''}. Buckets made outside Tramline share it too, which isn't counted here.
						</li>
					{/if}
					<li>
						{rate(cost.storedPerUnitMonth)} per {cost.unit} a month stored{cost.base
							? ' past that'
							: ''}.
					</li>
					<li>
						{rate(cost.egressPerUnit)} per {cost.unit} sent to the internet{cost.base
							? ' past that'
							: ''}, which isn't in the estimate: Tramline can't see the traffic.
					</li>
				</ul>
				<p class="text-xs text-muted-foreground">
					{cost.estimate
						? "The adapter's price table has no price for this region, so this is the provider's usual one. "
						: ''}From
					<!-- eslint-disable svelte/no-navigation-without-resolve -- the provider's price page -->
					<a
						class="underline underline-offset-2"
						href={cost.source}
						target="_blank"
						rel="noreferrer">the provider's prices</a
					>, without tax or requests.
					<!-- eslint-enable svelte/no-navigation-without-resolve -->
				</p>
			{/if}
		</section>

		<section class="space-y-2">
			<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Access</h3>
			<p class="text-muted-foreground">
				Private: nothing reaches it without a key. A service that references its variables, e.g.
				<code class="font-mono text-xs">{example}</code>, gets a key of its own when it deploys,
				which reaches only this bucket and is revoked once it no longer uses it.
			</p>
			<p class="text-muted-foreground">
				Variables: {#each references as name, i (name)}<code class="font-mono text-xs">{name}</code
					>{i < references.length - 1 ? ', ' : ''}{/each}.
			</p>
		</section>

		<section class="space-y-2">
			<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
				Encryption at rest
			</h3>
			<p class="text-muted-foreground">
				{#if info.location.kind === 'self-hosted'}
					Garage doesn't encrypt what it stores: objects are as safe as the node's disk. Use nodes
					with encrypted disks, or encrypt objects in your app, for anything sensitive.
				{:else if info.encryptedAtRest}
					The provider encrypts every object it stores.
				{:else}
					The provider doesn't say it encrypts what it stores: encrypt objects in your app for
					anything sensitive.
				{/if}
			</p>
		</section>

		<section class="space-y-2">
			<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Keys</h3>
			<p
				class={cn(
					'text-xs',
					info.keyScope === 'service'
						? 'text-muted-foreground'
						: 'text-amber-700 dark:text-amber-400'
				)}
				data-testid="bucket-key-scope"
			>
				{KEY_SCOPE[info.keyScope]}
			</p>
			{#if info.keys.length}
				<ul class="divide-y rounded-md border">
					{#each info.keys as key, i (i)}
						<li class="flex items-center justify-between gap-3 px-3 py-2">
							<span>{key.service}</span>
							<span
								class={cn(
									'text-xs',
									key.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'
								)}
								title={key.error ?? undefined}
							>
								{KEY_STATUS[key.status]}{key.error ? `: ${key.error}` : ''}
							</span>
						</li>
					{/each}
				</ul>
				<p class="text-xs text-muted-foreground">
					Keys are never shown: each service finds its key in its variables.
				</p>
			{:else}
				<p class="text-muted-foreground">
					No service has a key yet. One gets one when it's deployed referencing this bucket.
				</p>
			{/if}
		</section>
	</div>
{/if}
