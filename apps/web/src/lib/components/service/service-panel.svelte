<script lang="ts">
	import { api } from '#lib/api.js';
	import ServiceIcon from '#lib/components/canvas/service-icon.svelte';
	import StatusBadge from '#lib/components/canvas/status-badge.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import { reportError } from '#lib/forms.js';
	import type { Workspace } from '#lib/resources/workspace.svelte.js';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import XIcon from '@lucide/svelte/icons/x';
	import {
		webPort,
		type CanvasService,
		type ServiceConfigPatch,
		type ServiceConfigView
	} from '@tramline/contracts';
	import { tick } from 'svelte';
	import { toast } from 'svelte-sonner';
	import BackupsPanel from './backups-panel.svelte';
	import BucketPanel from './bucket-panel.svelte';
	import CustomDomains from './custom-domains.svelte';
	import DataBrowser from './data-browser.svelte';
	import Mailboxes from './mailboxes.svelte';
	import ObjectBrowser from './object-browser.svelte';
	import DeploymentsList from './deployments-list.svelte';
	import ServiceSettings from './service-settings.svelte';
	import VariablesEditor from './variables-editor.svelte';
	import ServiceMetrics from '#lib/components/metrics/service-metrics.svelte';
	import Traffic from '#lib/components/metrics/traffic.svelte';

	let {
		workspace,
		service,
		tab = $bindable('deployments'),
		section = $bindable(),
		onclose
	}: {
		workspace: Workspace;
		service: CanvasService;
		tab?: string;
		/** A part of the tab to scroll to, once: `networking` in Settings. */
		section?: string;
		onclose: () => void;
	} = $props();

	const client = api();
	let view = $state<ServiceConfigView>();
	let suggestions = $state<string[]>([]);

	// a response for another service or environment than the one now shown is dropped:
	// the effect's cleanup runs as soon as either changes
	$effect(() => {
		void workspace.version;
		let current = true;
		client.services
			.config(service.id, workspace.environmentId)
			.then((v) => {
				if (current) view = v;
			})
			.catch(reportError);
		return () => (current = false);
	});

	$effect(() => {
		void workspace.version;
		let current = true;
		workspace.referenceSuggestions(service.id).then((s) => {
			if (current) suggestions = s;
		}, reportError);
		return () => (current = false);
	});

	$effect(() => {
		if (!section || !view) return;
		const id = `settings-${section}`;
		section = undefined;
		tick().then(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }));
	});

	async function stage(patch: ServiceConfigPatch) {
		try {
			view = await workspace.track(
				client.services.stageConfig(service.id, workspace.environmentId, patch)
			);
		} catch (error) {
			reportError(error);
		}
	}

	// a private service with a port: Tramline's sign-in guards its own address
	const openable = $derived(!service.url && !!view?.applied && !!webPort(view.applied));
	let opening = $state(false);

	async function openPrivate() {
		// the tab opens on the click itself, so it isn't taken for a popup
		const tab = window.open('', '_blank');
		try {
			if (tab) tab.document.title = tab.document.body.textContent = 'Opening…';
		} catch {
			// not ours to write to: it fills in when the address arrives
		}
		opening = true;
		try {
			const { url } = await client.services.open(service.id, workspace.environmentId);
			if (tab) {
				tab.opener = null;
				tab.location.href = url;
			} else {
				window.open(url, '_blank', 'noopener');
			}
		} catch (error) {
			tab?.close();
			reportError(error);
		} finally {
			opening = false;
		}
	}

	async function rename(name: string) {
		try {
			await client.services.update(service.id, { name });
			toast.success(`Renamed to ${name}`);
		} catch (error) {
			reportError(error);
		}
	}

	async function remove(confirm: string | null) {
		try {
			await client.services.remove(service.id, confirm ? { confirm } : {});
			onclose();
			toast.success(`Deleted ${service.name}`);
		} catch (error) {
			reportError(error);
		}
	}
</script>

<aside
	class="absolute inset-y-0 right-0 z-20 flex w-full max-w-xl flex-col border-l bg-background shadow-2xl"
	aria-label="{service.name} service"
	data-testid="service-panel"
>
	<header class="flex items-center gap-3 border-b px-4 py-3">
		<ServiceIcon kind={service.kind} icon={service.icon} />
		<div class="min-w-0 flex-1">
			<h2 class="truncate font-semibold">{service.name}</h2>
			<div class="flex items-center gap-3">
				<StatusBadge status={service.status} />
				{#if service.url}
					<a
						href={service.url}
						target="_blank"
						rel="external noreferrer"
						class="truncate text-xs text-muted-foreground underline-offset-2 hover:underline"
						data-testid="service-url"
					>
						{service.url}
					</a>
				{/if}
			</div>
		</div>
		{#if openable}
			<Button
				variant="outline"
				size="sm"
				disabled={opening}
				onclick={openPrivate}
				title="Open this private service, signed in as you: only people in this organization get in"
			>
				<ExternalLinkIcon />
				Open
			</Button>
		{/if}
		<Button variant="ghost" size="icon-sm" aria-label="Close panel" onclick={onclose}>
			<XIcon />
		</Button>
	</header>

	<Tabs.Root bind:value={tab} class="flex min-h-0 flex-1 flex-col gap-0">
		<Tabs.List class="mx-4 mt-3">
			<Tabs.Trigger value="deployments">Deployments</Tabs.Trigger>
			<Tabs.Trigger value="variables">Variables</Tabs.Trigger>
			{#if service.kind === 'bucket'}
				<Tabs.Trigger value="bucket">Bucket</Tabs.Trigger>
				<Tabs.Trigger value="objects">Objects</Tabs.Trigger>
			{/if}
			{#if service.kind === 'database' && service.icon === 'postgres'}
				<Tabs.Trigger value="data">Data</Tabs.Trigger>
			{/if}
			{#if service.mailServer}
				<Tabs.Trigger value="mailboxes">Mailboxes</Tabs.Trigger>
			{/if}
			{#if service.volumeMountPath}
				<Tabs.Trigger value="backups">Backups</Tabs.Trigger>
			{/if}
			<Tabs.Trigger value="metrics">Metrics</Tabs.Trigger>
			<Tabs.Trigger value="traffic">Traffic</Tabs.Trigger>
			<Tabs.Trigger value="settings">Settings</Tabs.Trigger>
		</Tabs.List>
		<div class="min-h-0 flex-1 overflow-y-auto">
			<Tabs.Content value="deployments" class="p-4">
				<DeploymentsList
					serviceId={service.id}
					environmentId={workspace.environmentId}
					version={workspace.version}
				/>
			</Tabs.Content>
			<Tabs.Content value="variables" class="p-4">
				<VariablesEditor
					track={(request) => workspace.track(request)}
					environmentId={workspace.environmentId}
					serviceId={service.id}
					version={workspace.version}
					{suggestions}
				/>
			</Tabs.Content>
			{#if service.mailServer}
				<Tabs.Content value="mailboxes" class="p-4">
					<Mailboxes
						serviceId={service.id}
						environmentId={workspace.environmentId}
						version={workspace.version}
						track={(request) => workspace.track(request)}
					/>
				</Tabs.Content>
			{/if}
			{#if service.kind === 'bucket'}
				<!-- only for buckets: it asks the API for the bucket, which other services aren't -->
				<Tabs.Content value="bucket" class="p-4">
					<BucketPanel
						serviceId={service.id}
						serviceName={service.name}
						environmentId={workspace.environmentId}
						version={workspace.version}
					/>
				</Tabs.Content>
				<Tabs.Content value="objects" class="p-4">
					<!-- mounted only while open, so it lists the bucket fresh each time -->
					{#if tab === 'objects'}
						<ObjectBrowser serviceId={service.id} environmentId={workspace.environmentId} />
					{/if}
				</Tabs.Content>
			{/if}
			<Tabs.Content value="data" class="p-4">
				<!-- mounted only while open, so it reads the database fresh each time -->
				{#if tab === 'data'}
					<DataBrowser serviceId={service.id} environmentId={workspace.environmentId} />
				{/if}
			</Tabs.Content>
			<Tabs.Content value="backups" class="p-4">
				<BackupsPanel
					serviceId={service.id}
					environmentId={workspace.environmentId}
					version={workspace.version}
				/>
			</Tabs.Content>
			<Tabs.Content value="metrics" class="p-4">
				<ServiceMetrics serviceId={service.id} environmentId={workspace.environmentId} />
			</Tabs.Content>
			<Tabs.Content value="traffic" class="p-4">
				<!-- mounted only while open, so it doesn't poll in the background -->
				{#if tab === 'traffic'}
					<Traffic serviceId={service.id} environmentId={workspace.environmentId} />
				{/if}
			</Tabs.Content>
			<Tabs.Content value="settings">
				{#if view}
					<ServiceSettings
						{service}
						environmentName={workspace.environment.name}
						{view}
						onstage={stage}
						onrename={rename}
						ondelete={remove}
					>
						{#snippet networking()}
							<CustomDomains
								serviceId={service.id}
								environmentId={workspace.environmentId}
								version={workspace.version}
								hasPort={!!view && webPort(view.effective) !== null}
								opensPorts={!!view?.effective.networking.publicPorts?.length}
								certificate={view?.effective.networking.certificate ?? null}
								oncertificate={(certificate) => stage({ networking: { certificate } })}
							/>
						{/snippet}
					</ServiceSettings>
				{/if}
			</Tabs.Content>
		</div>
	</Tabs.Root>
</aside>
