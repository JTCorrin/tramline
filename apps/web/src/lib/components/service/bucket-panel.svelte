<script lang="ts">
	import { api } from '#lib/api.js';
	import { reportError } from '#lib/forms.js';
	import { formatBytes, timeAgo } from '#lib/format.js';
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
