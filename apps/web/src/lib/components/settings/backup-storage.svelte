<script lang="ts">
	import DocsLink from '#lib/components/docs/docs-link.svelte';
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { reportError } from '#lib/forms.js';
	import type { BackupStorage, CanvasBucket, ControlPlaneBackupStatus } from '@tramline/contracts';
	import { formatBytes, timeAgo } from '#lib/format.js';
	import { toast } from 'svelte-sonner';

	let {
		storage,
		canManage,
		buckets = [],
		controlPlane
	}: {
		storage: BackupStorage | null;
		canManage: boolean;
		/** Bucket services on canvases, which backups can go to instead. */
		buckets?: CanvasBucket[];
		controlPlane: ControlPlaneBackupStatus | null;
	} = $props();

	const keyOf = (b: { serviceId: string; environmentId: string }) =>
		`${b.serviceId}:${b.environmentId}`;
	let source = $derived<'canvas' | 's3'>(storage?.canvasBucket ? 'canvas' : 's3');
	let chosen = $derived(storage?.canvasBucket ? keyOf(storage.canvasBucket) : '');
	const chosenBucket = $derived(buckets.find((b) => keyOf(b) === chosen));

	let current = $derived(storage);
	// a bucket set up by hand, whose fields the form shows
	const manual = $derived(current?.canvasBucket ? null : current);
	let endpoint = $derived(manual?.endpoint ?? '');
	let region = $derived(manual?.region ?? 'us-east-1');
	let bucket = $derived(manual?.bucket ?? '');
	let prefix = $derived(current?.prefix ?? '');
	let accessKeyId = $derived(manual?.accessKeyId ?? '');
	let secretAccessKey = $state('');
	let pathStyle = $derived(manual?.pathStyle ?? true);
	let busy = $state(false);

	async function save(event: SubmitEvent) {
		event.preventDefault();
		busy = true;
		try {
			if (source === 'canvas') {
				if (!chosenBucket) throw new Error('Choose a bucket');
				current = await api().backups.saveStorage({
					canvasBucket: {
						serviceId: chosenBucket.serviceId,
						environmentId: chosenBucket.environmentId
					},
					prefix
				});
				toast.success('Backup storage saved');
				return;
			}
			current = await api().backups.saveStorage({
				endpoint,
				region,
				bucket,
				prefix,
				accessKeyId,
				secretAccessKey: secretAccessKey || undefined,
				pathStyle
			});
			secretAccessKey = '';
			toast.success('Backup storage saved');
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}

	async function test() {
		busy = true;
		try {
			await api().backups.testStorage();
			toast.success('Connected: Tramline can write to the bucket');
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}
</script>

<Card.Root data-testid="backup-storage">
	<Card.Header>
		<Card.Title>Backups</Card.Title>
		<Card.Description>
			A bucket on one of your canvases, or any S3-compatible bucket (AWS S3, Cloudflare R2,
			Backblaze B2, MinIO…), for this organization's backups. Backups are encrypted on the node
			before they are uploaded, and nodes only ever get short-lived links to single files, never the
			bucket's credentials.
			<DocsLink page="backups">How backups work</DocsLink>
		</Card.Description>
	</Card.Header>
	<Card.Content>
		{#if canManage}
			<form class="space-y-4" onsubmit={save}>
				<div class="flex gap-4 text-sm" role="radiogroup" aria-label="Where backups go">
					<label class="flex items-center gap-2">
						<input type="radio" name="bk-source" value="canvas" bind:group={source} />
						On a canvas
					</label>
					<label class="flex items-center gap-2">
						<input type="radio" name="bk-source" value="s3" bind:group={source} />
						Set up by hand
					</label>
				</div>
				{#if source === 'canvas'}
					<div class="grid gap-4 sm:grid-cols-2">
						<Field.Field>
							<Field.Label for="bk-canvas">Bucket</Field.Label>
							<select
								id="bk-canvas"
								class="h-9 rounded-md border bg-transparent px-3 text-sm"
								bind:value={chosen}
								required
							>
								<option value="" disabled>
									{buckets.length ? 'Choose a bucket' : 'No buckets yet: add one to a canvas'}
								</option>
								{#each buckets as b (keyOf(b))}
									<option value={keyOf(b)}>{b.label}{b.selfHosted ? ' · self-hosted' : ''}</option>
								{/each}
							</select>
						</Field.Field>
						<Field.Field>
							<Field.Label for="bk-canvas-prefix">Folder (optional)</Field.Label>
							<Input id="bk-canvas-prefix" placeholder="tramline" bind:value={prefix} />
						</Field.Field>
					</div>
					<p class="text-xs text-muted-foreground">
						Tramline makes a key of its own to it, and refuses to delete it while backups go there.
						{#if chosenBucket?.selfHosted}
							A self-hosted bucket lives on one of your nodes: back up volumes on other nodes to it,
							as backups on the same node are lost with it.
						{/if}
					</p>
					{#if current?.canvasBucket && current.waiting}
						<p class="text-sm text-muted-foreground" data-testid="backup-storage-waiting">
							{current.waiting}…
						</p>
					{/if}
				{:else}
					<div class="grid gap-4 sm:grid-cols-2">
						<Field.Field class="sm:col-span-2">
							<Field.Label for="bk-endpoint">Endpoint</Field.Label>
							<Input
								id="bk-endpoint"
								placeholder="https://s3.eu-west-1.amazonaws.com"
								bind:value={endpoint}
								required
							/>
						</Field.Field>
						<Field.Field>
							<Field.Label for="bk-bucket">Bucket</Field.Label>
							<Input id="bk-bucket" bind:value={bucket} required />
						</Field.Field>
						<Field.Field>
							<Field.Label for="bk-region">Region</Field.Label>
							<Input id="bk-region" bind:value={region} />
						</Field.Field>
						<Field.Field>
							<Field.Label for="bk-key">Access key ID</Field.Label>
							<Input id="bk-key" bind:value={accessKeyId} autocomplete="off" required />
						</Field.Field>
						<Field.Field>
							<Field.Label for="bk-secret">Secret access key</Field.Label>
							<Input
								id="bk-secret"
								type="password"
								autocomplete="new-password"
								placeholder={manual ? 'Saved; leave empty to keep' : ''}
								bind:value={secretAccessKey}
								required={!manual}
							/>
						</Field.Field>
						<Field.Field>
							<Field.Label for="bk-prefix">Folder (optional)</Field.Label>
							<Input id="bk-prefix" placeholder="tramline" bind:value={prefix} />
						</Field.Field>
						<div class="flex items-center gap-3 self-end pb-2">
							<Switch
								id="bk-path-style"
								bind:checked={pathStyle}
								aria-label="Path-style addressing"
							/>
							<label for="bk-path-style" class="text-sm"
								>Path-style URLs (MinIO, most self-hosted)</label
							>
						</div>
					</div>
				{/if}
				<div class="flex gap-2">
					<Button type="submit" disabled={busy}>Save</Button>
					{#if current}
						<Button type="button" variant="outline" disabled={busy} onclick={test}>
							Test connection
						</Button>
					{/if}
				</div>
			</form>
		{:else if current?.canvasBucket}
			<p class="text-sm text-muted-foreground">
				Backups go to {current.canvasBucket.label}.
			</p>
		{:else if current}
			<p class="text-sm text-muted-foreground">
				Backups go to <code class="font-mono">{current.bucket}</code> at
				<code class="font-mono">{current.endpoint}</code>.
			</p>
		{:else}
			<p class="text-sm text-muted-foreground">
				An organization owner or admin can set up backup storage.
			</p>
		{/if}
		{#if controlPlane}
			<div class="mt-6 space-y-1 border-t pt-4 text-sm" data-testid="control-plane-backups">
				<div class="font-medium">This install's database</div>
				{#if !controlPlane.configured}
					<p class="text-muted-foreground">
						Not backed up. Set <code class="font-mono">TRAMLINE_BACKUP_S3_*</code> to snapshot it, encrypted,
						every hour.
					</p>
				{:else}
					{#if controlPlane.snapshot}
						<p class={controlPlane.snapshot.status === 'failed' ? 'text-destructive' : ''}>
							{controlPlane.snapshot.status === 'succeeded'
								? `Last snapshot ${timeAgo(controlPlane.snapshot.createdAt)} (${formatBytes(controlPlane.snapshot.size ?? 0)})`
								: `Snapshot failed ${timeAgo(controlPlane.snapshot.createdAt)}: ${controlPlane.snapshot.error}`}
						</p>
					{:else}
						<p class="text-muted-foreground">The first snapshot runs within a minute.</p>
					{/if}
					{#if controlPlane.drill}
						<p
							class={controlPlane.drill.status === 'failed'
								? 'text-destructive'
								: 'text-muted-foreground'}
						>
							{controlPlane.drill.status === 'succeeded'
								? `Restore drill passed ${timeAgo(controlPlane.drill.createdAt)}: the newest snapshot decrypts and passes SQLite's integrity check`
								: `Restore drill failed ${timeAgo(controlPlane.drill.createdAt)}: ${controlPlane.drill.error}`}
						</p>
					{/if}
				{/if}
			</div>
		{/if}
	</Card.Content>
</Card.Root>
