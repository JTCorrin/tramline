<script lang="ts">
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { formatBytes, timeAgo } from '#lib/format.js';
	import { reportError } from '#lib/forms.js';
	import { BUCKET_OBJECT_MAX_BYTES, type BucketObjects } from '@tramline/contracts';
	import { toast } from 'svelte-sonner';

	/** A bucket's objects, a folder at a time: download, upload and delete them. */
	let { serviceId, environmentId }: { serviceId: string; environmentId: string } = $props();

	const client = api();
	let prefix = $state('');
	let page = $state<BucketObjects | null>(null);
	let error = $state<string | null>(null);
	let busy = $state(false);
	let picker = $state<HTMLInputElement>();
	let retry: ReturnType<typeof setTimeout> | undefined;

	const MAX_MIB = BUCKET_OBJECT_MAX_BYTES / 1024 / 1024;
	const name = (key: string) => key.slice(prefix.length);
	const crumbs = $derived(
		prefix
			.split('/')
			.filter(Boolean)
			.map((part, i, parts) => ({ part, prefix: `${parts.slice(0, i + 1).join('/')}/` }))
	);

	async function load(more = false) {
		clearTimeout(retry);
		busy = true;
		try {
			const next = await client.services.objects(serviceId, environmentId, {
				prefix,
				token: more ? page?.next : null
			});
			error = null;
			page =
				more && page
					? {
							...next,
							folders: [...page.folders, ...next.folders],
							objects: [...page.objects, ...next.objects]
						}
					: next;
			// its key is being made: ask again shortly
			if (next.waiting) retry = setTimeout(() => void load(), 2000);
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			busy = false;
		}
	}

	function open(folder: string) {
		prefix = folder;
		page = null;
		void load();
	}

	$effect(() => {
		void load();
		return () => clearTimeout(retry);
	});

	async function upload(files: FileList | null) {
		const list = [...(files ?? [])];
		if (picker) picker.value = '';
		const tooBig = list.filter((f) => f.size > BUCKET_OBJECT_MAX_BYTES);
		if (tooBig.length) {
			toast.error(
				`${tooBig.map((f) => f.name).join(', ')} ${tooBig.length === 1 ? 'is' : 'are'} over ${MAX_MIB} MiB: use an S3 client for big objects`
			);
		}
		const sending = list.filter((f) => f.size <= BUCKET_OBJECT_MAX_BYTES);
		if (!sending.length) return;
		busy = true;
		try {
			for (const file of sending) {
				await client.services.uploadObject(
					serviceId,
					environmentId,
					`${prefix}${file.name}`,
					file,
					file.type || 'application/octet-stream'
				);
			}
			toast.success(
				sending.length === 1 ? `Uploaded ${sending[0]!.name}` : `Uploaded ${sending.length} files`
			);
		} catch (e) {
			reportError(e);
		} finally {
			busy = false;
			void load();
		}
	}

	async function remove(key: string) {
		if (!confirm(`Delete ${key}? It can't be brought back.`)) return;
		busy = true;
		try {
			await client.services.deleteObjects(serviceId, { environmentId, keys: [key] });
			toast.success(`Deleted ${name(key)}`);
		} catch (e) {
			reportError(e);
		} finally {
			busy = false;
			void load();
		}
	}

	const download = (key: string) =>
		`/api/v1${client.services.objectDownloadPath(serviceId, environmentId, key)}`;
</script>

<div class="space-y-3 text-sm" data-testid="object-browser">
	<div class="flex items-center gap-2">
		<nav class="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-xs" aria-label="Folder">
			<button class="font-medium hover:underline" onclick={() => open('')}>Bucket</button>
			{#each crumbs as crumb (crumb.prefix)}
				<span class="text-muted-foreground">/</span>
				<button class="hover:underline" onclick={() => open(crumb.prefix)}>{crumb.part}</button>
			{/each}
		</nav>
		<input
			bind:this={picker}
			type="file"
			multiple
			class="hidden"
			data-testid="object-upload"
			onchange={(e) => upload(e.currentTarget.files)}
		/>
		<Button
			variant="outline"
			size="sm"
			disabled={busy || !!page?.waiting || !!error}
			onclick={() => picker?.click()}>Upload</Button
		>
		<Button variant="ghost" size="sm" disabled={busy} onclick={() => load()}>Refresh</Button>
	</div>
	<p class="text-xs text-muted-foreground">
		Uploads and downloads go through Tramline, up to {MAX_MIB} MiB each from a self-hosted bucket; a provider's
		bucket hands downloads over directly. Use an S3 client for bigger objects.
	</p>

	{#if error}
		<div class="rounded-lg border border-dashed p-6 text-center text-muted-foreground">
			{error}
		</div>
	{:else if !page}
		<p class="text-muted-foreground">Loading…</p>
	{:else if page.waiting}
		<div
			class="rounded-lg border border-dashed p-6 text-center text-muted-foreground"
			data-testid="object-browser-waiting"
		>
			{page.waiting}…
		</div>
	{:else if !page.folders.length && !page.objects.length}
		<div class="rounded-lg border border-dashed p-6 text-center text-muted-foreground">
			{prefix ? 'This folder is empty.' : 'No objects yet.'}
		</div>
	{:else}
		<ul class="divide-y rounded-md border" data-testid="object-list">
			{#each page.folders as folder (folder)}
				<li class="flex items-center gap-3 px-3 py-2">
					<button
						class="min-w-0 flex-1 truncate text-left hover:underline"
						onclick={() => open(folder)}>{name(folder)}</button
					>
				</li>
			{/each}
			{#each page.objects as object (object.key)}
				<li class="flex items-center gap-3 px-3 py-2">
					<span class="min-w-0 flex-1 truncate font-mono text-xs" title={object.key}
						>{name(object.key)}</span
					>
					<span class="shrink-0 text-xs text-muted-foreground tabular-nums"
						>{formatBytes(object.size)}{object.lastModified
							? ` · ${timeAgo(object.lastModified)}`
							: ''}</span
					>
					<!-- eslint-disable svelte/no-navigation-without-resolve -- an API download, not a page -->
					<a class="shrink-0 text-xs underline underline-offset-2" href={download(object.key)}
						>Download</a
					>
					<!-- eslint-enable svelte/no-navigation-without-resolve -->
					<button
						class="shrink-0 text-xs text-destructive hover:underline disabled:opacity-50"
						disabled={busy}
						onclick={() => remove(object.key)}>Delete</button
					>
				</li>
			{/each}
		</ul>
		{#if page.next}
			<Button variant="ghost" size="sm" disabled={busy} onclick={() => load(true)}>Load more</Button
			>
		{/if}
	{/if}
</div>
