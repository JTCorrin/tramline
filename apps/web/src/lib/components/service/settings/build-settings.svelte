<script lang="ts">
	import SourceDialog from '#lib/components/canvas/source-dialog.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import {
		SCAN_MODES,
		type ServiceConfig,
		type ServiceConfigPatch,
		type ServiceConfigView
	} from '@tramline/contracts';
	import CommitInput from '../commit-input.svelte';
	import Setting from '../setting.svelte';

	let {
		view,
		onstage
	}: {
		view: ServiceConfigView;
		onstage: (patch: ServiceConfigPatch) => void;
	} = $props();

	const config = $derived(view.effective);
	const staged = (key: keyof ServiceConfig['build']) =>
		view.applied !== null && view.applied.build[key] !== config.build[key];
	const sourceStaged = $derived(
		view.applied !== null && JSON.stringify(view.applied.source) !== JSON.stringify(config.source)
	);
	const stageBuild = (values: Partial<ServiceConfig['build']>) => onstage({ build: values });

	const SCAN_LABELS: Record<(typeof SCAN_MODES)[number], string> = {
		warn: 'Scan and warn',
		block: 'Block fixable critical vulnerabilities',
		off: 'Off'
	};
	const scanMode = $derived(config.build.scan ?? 'warn');
	/** Open while connecting a repository in place of the image. */
	let connecting = $state<'repo' | undefined>(undefined);
</script>

<section class="space-y-4">
	<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Source</h3>
	{#if config.source?.type === 'repo'}
		{@const source = config.source}
		<Setting label="Repository" for="source-repo" staged={sourceStaged}>
			<CommitInput
				id="source-repo"
				mono
				value={source.repo}
				onsave={(v) => v && onstage({ source: { ...source, repo: v } })}
			/>
		</Setting>
		<div class="flex items-center justify-between gap-4 rounded-lg border p-3">
			<div>
				<div class="text-sm font-medium">Deploy on push</div>
				<p class="text-xs text-muted-foreground">
					Build and deploy every new commit on {source.branch}.
					{source.installationId ? 'Connected through the GitHub App.' : ''}
				</p>
			</div>
			<Switch
				checked={source.autoDeploy !== false}
				onCheckedChange={(checked) => onstage({ source: { ...source, autoDeploy: checked } })}
				aria-label="Deploy on push"
			/>
		</div>
		<div class="grid grid-cols-2 gap-3">
			<Setting label="Branch" for="source-branch">
				<CommitInput
					id="source-branch"
					mono
					value={source.branch}
					onsave={(v) => v && onstage({ source: { ...source, branch: v } })}
				/>
			</Setting>
			<Setting label="Root directory" for="source-root">
				<CommitInput
					id="source-root"
					mono
					value={source.rootDirectory}
					onsave={(v) => onstage({ source: { ...source, rootDirectory: v ?? '/' } })}
				/>
			</Setting>
		</div>
	{:else}
		<Setting
			label="Image"
			for="source-image"
			staged={sourceStaged}
			description={config.source ? undefined : 'Set an image to make this service deployable.'}
		>
			<CommitInput
				id="source-image"
				mono
				placeholder="nginx:latest"
				value={config.source?.type === 'image' ? config.source.image : null}
				onsave={(v) => onstage({ source: v ? { type: 'image', image: v } : null })}
			/>
		</Setting>
		<div class="flex items-center justify-between gap-3">
			<p class="text-xs text-muted-foreground">
				Or build it from a repository instead, deploying every new commit. Its variables, files and
				settings stay.
			</p>
			<Button variant="outline" size="sm" onclick={() => (connecting = 'repo')}>
				Connect a repository
			</Button>
		</div>
	{/if}
</section>

<SourceDialog
	bind:kind={connecting}
	submitLabel="Connect"
	oncreate={async (source) => onstage({ source })}
/>

{#if config.source?.type === 'repo'}
	<section class="space-y-4">
		<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Build</h3>
		<Setting label="Builder" staged={staged('builder')}>
			<Select.Root
				type="single"
				value={config.build.builder}
				onValueChange={(v) => stageBuild({ builder: v as 'railpack' | 'dockerfile' })}
			>
				<Select.Trigger class="w-full">
					{config.build.builder === 'railpack'
						? 'Railpack (a Dockerfile is used if present)'
						: 'Dockerfile'}
				</Select.Trigger>
				<Select.Content>
					<Select.Item value="railpack">Railpack (zero config)</Select.Item>
					<Select.Item value="dockerfile">Dockerfile</Select.Item>
				</Select.Content>
			</Select.Root>
		</Setting>
		{#if config.build.builder === 'dockerfile'}
			<Setting label="Dockerfile path" for="build-dockerfile" staged={staged('dockerfilePath')}>
				<CommitInput
					id="build-dockerfile"
					mono
					placeholder="Dockerfile"
					value={config.build.dockerfilePath}
					onsave={(v) => stageBuild({ dockerfilePath: v })}
				/>
			</Setting>
		{:else}
			<Setting label="Build command" for="build-command" staged={staged('buildCommand')}>
				<CommitInput
					id="build-command"
					mono
					placeholder="Detected automatically"
					value={config.build.buildCommand}
					onsave={(v) => stageBuild({ buildCommand: v })}
				/>
			</Setting>
		{/if}
		<Setting
			label="Watch paths"
			for="build-watch-paths"
			staged={staged('watchPaths')}
			description="Deploy a push only if it changes a matching file. One gitignore-style pattern per line, e.g. src/** or !**/*.md. Empty: any change."
		>
			<Textarea
				id="build-watch-paths"
				class="min-h-16 font-mono text-xs"
				placeholder="src/**"
				value={(config.build.watchPaths ?? []).join('\n')}
				onchange={(event) => {
					const watchPaths = event.currentTarget.value
						.split('\n')
						.map((line) => line.trim())
						.filter(Boolean);
					if (JSON.stringify(watchPaths) !== JSON.stringify(config.build.watchPaths ?? []))
						stageBuild({ watchPaths });
				}}
			/>
		</Setting>
		<div class="flex items-start justify-between gap-4">
			<div class="space-y-1">
				<label for="build-rebuild-variables" class="flex items-center gap-2 text-sm font-medium">
					Rebuild when variables change
					{#if staged('rebuildOnVariableChange')}
						<span class="size-1.5 rounded-full bg-amber-400" title="Changed, not deployed yet"
						></span>
					{/if}
				</label>
				<p class="text-xs text-muted-foreground">
					Off: a change to variables alone runs the image already built, in seconds. Variables
					frameworks bake into a build (NEXT_PUBLIC_, VITE_, PUBLIC_…) rebuild anyway. Turn on if
					the build reads other variables.
				</p>
			</div>
			<Switch
				id="build-rebuild-variables"
				checked={!!config.build.rebuildOnVariableChange}
				onCheckedChange={(checked) => stageBuild({ rebuildOnVariableChange: checked })}
				aria-label="Rebuild when variables change"
			/>
		</div>
	</section>
{/if}

{#if config.source}
	<section class="space-y-4">
		<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Security</h3>
		<Setting
			label="Vulnerability scan"
			staged={staged('scan')}
			description={scanMode === 'block'
				? 'Images with critical vulnerabilities that have a fix are refused before they run.'
				: scanMode === 'warn'
					? 'Every image is scanned with Trivy before it runs; findings show on the deployment.'
					: 'Images run without being scanned.'}
		>
			<Select.Root
				type="single"
				value={scanMode}
				onValueChange={(v) => stageBuild({ scan: v as (typeof SCAN_MODES)[number] })}
			>
				<Select.Trigger class="w-full" aria-label="Vulnerability scan">
					{SCAN_LABELS[scanMode]}
				</Select.Trigger>
				<Select.Content>
					{#each SCAN_MODES as mode (mode)}
						<Select.Item value={mode}>{SCAN_LABELS[mode]}</Select.Item>
					{/each}
				</Select.Content>
			</Select.Root>
		</Setting>
	</section>
{/if}
