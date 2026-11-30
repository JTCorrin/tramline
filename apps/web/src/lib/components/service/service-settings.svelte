<script lang="ts">
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import type { CanvasService, ServiceConfigPatch, ServiceConfigView } from '@tramline/contracts';
	import type { Snippet } from 'svelte';
	import CommitInput from './commit-input.svelte';
	import Setting from './setting.svelte';
	import BuildSettings from './settings/build-settings.svelte';
	import DeploySettings from './settings/deploy-settings.svelte';
	import NetworkingSettings from './settings/networking-settings.svelte';

	let {
		service,
		environmentName,
		view,
		onstage,
		onrename,
		ondelete,
		networking
	}: {
		service: CanvasService;
		environmentName: string;
		view: ServiceConfigView;
		onstage: (patch: ServiceConfigPatch) => void;
		onrename: (name: string) => void;
		ondelete: () => void;
		/** Extra settings at the end of the Networking section, e.g. custom domains. */
		networking?: Snippet;
	} = $props();

	const config = $derived(view.effective);
	let confirmDelete = $state(false);
	const volumeStaged = $derived(
		view.applied !== null && view.applied.volume.mountPath !== config.volume.mountPath
	);
</script>

<div class="space-y-8 p-4">
	<section class="space-y-4">
		<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Service</h3>
		<Setting
			label="Name"
			for="service-name"
			description="Also used in references, e.g. &#36;&#123;&#123;{service.name}.KEY&#125;&#125;"
		>
			<CommitInput id="service-name" value={service.name} onsave={(v) => v && onrename(v)} />
		</Setting>
	</section>

	<BuildSettings {view} {onstage} />
	<DeploySettings {view} {onstage} />
	<NetworkingSettings {service} {environmentName} {view} {onstage} {networking} />

	{#if config.source}
		<section class="space-y-4">
			<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Volume</h3>
			<Setting
				label="Mount path"
				for="volume-mount"
				staged={volumeStaged}
				description={config.volume.mountPath
					? `Data written here survives deploys and restarts. Deploys stop the running container before starting the new one, and the service runs a single replica. Exposed as $TRAMLINE_VOLUME_MOUNT_PATH.`
					: 'Add a volume to keep data across deploys, e.g. /data.'}
			>
				<CommitInput
					id="volume-mount"
					mono
					placeholder="No volume"
					value={config.volume.mountPath}
					onsave={(v) => onstage({ volume: { mountPath: v } })}
				/>
			</Setting>
		</section>
	{/if}

	<section class="space-y-3 rounded-lg border border-destructive/40 p-4">
		<h3 class="text-sm font-medium">Delete service</h3>
		<p class="text-xs text-muted-foreground">
			Removes the service from every environment, along with its variables, deployments and any
			volume data.
		</p>
		<Button variant="destructive" size="sm" onclick={() => (confirmDelete = true)}>
			Delete {service.name}
		</Button>
	</section>
</div>

<AlertDialog.Root bind:open={confirmDelete}>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>Delete {service.name}?</AlertDialog.Title>
			<AlertDialog.Description>
				This removes it from every environment immediately. It cannot be undone.
			</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action variant="destructive" onclick={ondelete}
				>Delete service</AlertDialog.Action
			>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
