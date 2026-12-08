<script lang="ts">
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import { timeAgo } from '#lib/format.js';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type { UpdateStatus } from '@tramline/contracts';
	import { onDestroy, onMount } from 'svelte';
	import { toast } from 'svelte-sonner';

	/**
	 * The version Tramline runs and the latest release, with the button that
	 * updates to it (install admins). While an update runs, Tramline restarts:
	 * this keeps asking until the new version answers, then reloads the page.
	 */
	let status = $state<UpdateStatus | null>(null);
	let checking = $state(false);
	let unreachable = $state(false);
	let timer: ReturnType<typeof setTimeout> | undefined;

	const updating = $derived(status?.update && !status.update.finishedAt ? status.update : null);
	const failed = $derived(
		status?.update?.state === 'failed' && status.available ? status.update : null
	);
	const shortVersion = (v: string) => (status?.release ? v : v.slice(0, 12));

	async function load() {
		try {
			const next = await api().updates.status();
			unreachable = false;
			const was = status?.update;
			status = next;
			// the update finished while this page watched: the new version is serving it
			if (was && !was.finishedAt && next.update?.id === was.id && next.update.finishedAt) {
				if (next.update.state === 'succeeded') {
					toast.success(`Tramline is on ${next.update.version}`);
					setTimeout(() => location.reload(), 1_500);
				} else {
					toast.error(`The update to ${next.update.version} didn't work`);
				}
			}
		} catch {
			// restarting: it's back in a moment
			if (status?.update && !status.update.finishedAt) unreachable = true;
		}
		clearTimeout(timer);
		if (status?.update && !status.update.finishedAt) timer = setTimeout(load, 3_000);
	}

	onMount(load);
	onDestroy(() => clearTimeout(timer));

	async function check() {
		checking = true;
		try {
			status = await api().updates.check();
		} catch (error) {
			reportError(error);
		} finally {
			checking = false;
		}
	}

	async function install() {
		const latest = status?.latest;
		if (!status || !latest) return;
		if (
			!(await confirmAction({
				title: `Update Tramline to ${latest.version}?`,
				description: `Tramline restarts on ${latest.version}, so it can't be reached for a minute or two; deployments keep running. Its database is copied first, and if ${latest.version} doesn't start healthy, the agent goes back to ${status.current} and that copy. Then the agent next to Tramline updates too.`,
				confirmLabel: `Update to ${latest.version}`
			}))
		)
			return;
		try {
			status = await api().updates.install({ version: latest.version });
			timer = setTimeout(load, 3_000);
		} catch (error) {
			reportError(error);
		}
	}
</script>

{#if status}
	<div class="space-y-2 border-b px-4 py-2.5 text-xs" data-testid="control-plane-version">
		<div class="flex items-center justify-between gap-3">
			<div class="min-w-0">
				<span class="font-medium">Tramline</span>
				<code class="font-mono">{shortVersion(status.current)}</code>
				{#if updating}
					<span class="ml-1 inline-flex items-center gap-1 text-muted-foreground">
						<Loader2Icon class="size-3 animate-spin" />
						{unreachable
							? `Restarting on ${updating.version}…`
							: `Updating to ${updating.version}: ${updating.detail ?? 'waiting for the agent'}`}
					</span>
				{:else if status.available && status.latest}
					<span class="ml-1" data-testid="update-available">
						· <span class="font-medium">{status.latest.version}</span> is available
						<!-- eslint-disable svelte/no-navigation-without-resolve -- the release's page, on GitHub -->
						<a
							class="ml-1 inline-flex items-center gap-0.5 underline underline-offset-2"
							href={status.latest.url}
							target="_blank"
							rel="noreferrer">What's new <ExternalLinkIcon class="size-3" /></a
						>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
					</span>
				{:else if !status.release}
					<span class="text-muted-foreground">· not a release</span>
				{:else if !status.checking}
					<span class="text-muted-foreground">· update checks are off</span>
				{:else if status.checkedAt && !status.checkError}
					<span class="text-muted-foreground">
						· up to date, checked {timeAgo(status.checkedAt)}
					</span>
				{/if}
			</div>
			{#if !updating}
				{#if status.available && status.latest}
					<Button
						size="sm"
						class="h-7 shrink-0 text-xs"
						disabled={!!status.blocked}
						title={status.blocked ?? undefined}
						onclick={install}
						data-testid="install-update">Update</Button
					>
				{:else if status.checking}
					<Button
						size="sm"
						variant="outline"
						class="h-7 shrink-0 text-xs"
						disabled={checking}
						onclick={check}
					>
						{#if checking}<Loader2Icon class="size-3 animate-spin" />{/if}
						Check now
					</Button>
				{/if}
			{/if}
		</div>
		{#if status.available && status.blocked && !updating}
			<p class="text-muted-foreground">{status.blocked}</p>
		{/if}
		{#if failed}
			<p class="whitespace-pre-wrap text-destructive" data-testid="update-failed">
				The update to {failed.version} didn't work: {failed.error}
			</p>
		{/if}
		{#if status.checkError && status.checking}
			<p class="text-muted-foreground">Couldn't check for updates: {status.checkError}</p>
		{/if}
	</div>
{/if}
