<script lang="ts">
	import { api } from '#lib/api.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import {
		RESTART_POLICIES,
		type NodeSummary,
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
	const staged = (key: keyof ServiceConfig['deploy']) =>
		view.applied !== null && view.applied.deploy[key] !== config.deploy[key];
	const stage = (values: Partial<ServiceConfig['deploy']>) => onstage({ deploy: values });
	const toNumber = (value: string | null) => (value === null ? null : Number(value));

	const ANY_NODE = 'any';
	let nodes = $state<NodeSummary[]>([]);
	$effect(() => {
		api()
			.nodes.getAll()
			.then(
				(list) => (nodes = list),
				() => {}
			);
	});
	const nodeLabel = $derived(
		config.deploy.node
			? (nodes.find((n) => n.id === config.deploy.node)?.name ?? 'A removed node')
			: 'Any node'
	);

	const POLICY_LABELS: Record<(typeof RESTART_POLICIES)[number], string> = {
		on_failure: 'On failure',
		always: 'Always',
		never: 'Never'
	};
</script>

<section class="space-y-4">
	<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Deploy</h3>
	{#if config.deploy.args?.length}
		<!-- set by a template, for an image whose entrypoint needs arguments -->
		<Setting
			label="Start command"
			description="The image runs with these arguments to its own entrypoint, set by the template it came from."
		>
			<code class="block rounded-md border bg-muted px-3 py-2 font-mono text-xs break-all"
				>{config.deploy.args.join(' ')}</code
			>
		</Setting>
	{:else}
		<Setting label="Start command" for="deploy-start" staged={staged('startCommand')}>
			<CommitInput
				id="deploy-start"
				mono
				placeholder="Image or build default"
				value={config.deploy.startCommand}
				onsave={(v) => stage({ startCommand: v })}
			/>
		</Setting>
	{/if}
	<Setting
		label="Pre-deploy command"
		for="deploy-predeploy"
		staged={staged('preDeployCommand')}
		description="Runs once before each deploy starts, in the new version with this service's variables but no volume: database migrations, say. If it fails, nothing is deployed and the current version keeps running."
	>
		<CommitInput
			id="deploy-predeploy"
			mono
			placeholder="npx supabase db push --db-url &quot;$DATABASE_URL&quot; --yes"
			value={config.deploy.preDeployCommand ?? null}
			onsave={(v) => stage({ preDeployCommand: v })}
		/>
	</Setting>
	<div class="grid grid-cols-2 gap-3">
		<Setting label="Replicas" for="deploy-replicas" staged={staged('replicas')}>
			<CommitInput
				id="deploy-replicas"
				type="number"
				value={config.deploy.replicas}
				onsave={(v) => stage({ replicas: toNumber(v) ?? 1 })}
			/>
		</Setting>
		<Setting label="Restart policy" staged={staged('restartPolicy')}>
			<Select.Root
				type="single"
				value={config.deploy.restartPolicy}
				onValueChange={(v) => stage({ restartPolicy: v as (typeof RESTART_POLICIES)[number] })}
			>
				<Select.Trigger class="w-full">{POLICY_LABELS[config.deploy.restartPolicy]}</Select.Trigger>
				<Select.Content>
					{#each RESTART_POLICIES as policy (policy)}
						<Select.Item value={policy}>{POLICY_LABELS[policy]}</Select.Item>
					{/each}
				</Select.Content>
			</Select.Root>
		</Setting>
	</div>
	<Setting
		label="Healthcheck path"
		for="deploy-healthcheck"
		staged={staged('healthcheckPath')}
		description="New deployments only receive traffic once this returns 200."
	>
		<CommitInput
			id="deploy-healthcheck"
			mono
			placeholder="/health"
			value={config.deploy.healthcheckPath}
			onsave={(v) => stage({ healthcheckPath: v })}
		/>
	</Setting>
	<div class="grid grid-cols-2 gap-3">
		<Setting
			label="Memory limit (MB)"
			for="deploy-memory"
			staged={staged('memoryMb')}
			description="The container is killed if it exceeds this."
		>
			<CommitInput
				id="deploy-memory"
				type="number"
				placeholder="No limit"
				value={config.deploy.memoryMb}
				onsave={(v) => stage({ memoryMb: toNumber(v) })}
			/>
		</Setting>
		<Setting
			label="Memory request (MB)"
			for="deploy-memory-request"
			staged={staged('memoryRequestMb')}
			description="Reserved on the node for each replica. Defaults to the limit."
		>
			<CommitInput
				id="deploy-memory-request"
				type="number"
				placeholder={config.deploy.memoryMb ? String(config.deploy.memoryMb) : 'None'}
				value={config.deploy.memoryRequestMb}
				onsave={(v) => stage({ memoryRequestMb: toNumber(v) })}
			/>
		</Setting>
		<Setting
			label="CPU request"
			for="deploy-cpu-request"
			staged={staged('cpuRequest')}
			description="Cores reserved for each replica, e.g. 0.5."
		>
			<CommitInput
				id="deploy-cpu-request"
				type="number"
				step="0.05"
				placeholder="None"
				value={config.deploy.cpuRequest}
				onsave={(v) => stage({ cpuRequest: toNumber(v) })}
			/>
		</Setting>
		<Setting
			label="GPUs"
			for="deploy-gpus"
			staged={staged('gpus')}
			description="Whole GPUs for each replica. It only runs on a node that has them free."
		>
			<CommitInput
				id="deploy-gpus"
				type="number"
				placeholder="None"
				value={config.deploy.gpus?.count ?? null}
				onsave={(v) => {
					const count = toNumber(v);
					stage({
						gpus: count ? { model: null, minVramGb: null, ...config.deploy.gpus, count } : null
					});
				}}
			/>
		</Setting>
		{#if config.deploy.gpus}
			{@const gpus = config.deploy.gpus}
			<Setting
				label="GPU model"
				for="deploy-gpu-model"
				staged={staged('gpus')}
				description="Part of the name, e.g. A100 or H100. Any model if empty."
			>
				<CommitInput
					id="deploy-gpu-model"
					placeholder="Any"
					value={gpus.model}
					onsave={(v) => stage({ gpus: { ...gpus, model: v || null } })}
				/>
			</Setting>
			<Setting
				label="GPU memory (GB)"
				for="deploy-gpu-vram"
				staged={staged('gpus')}
				description="The least each GPU must have."
			>
				<CommitInput
					id="deploy-gpu-vram"
					type="number"
					placeholder="Any"
					value={gpus.minVramGb}
					onsave={(v) => stage({ gpus: { ...gpus, minVramGb: toNumber(v) } })}
				/>
			</Setting>
		{/if}
		<div class="flex items-start justify-between gap-3 rounded-lg border p-3">
			<div>
				<div class="flex items-center gap-2 text-sm font-medium">
					Read-only filesystem
					{#if staged('readOnlyRootFilesystem')}
						<span class="size-1.5 rounded-full bg-amber-400"></span>
					{/if}
				</div>
				<p class="text-xs text-muted-foreground">Only /tmp is writable.</p>
			</div>
			<Switch
				checked={config.deploy.readOnlyRootFilesystem}
				onCheckedChange={(checked) => stage({ readOnlyRootFilesystem: checked })}
				aria-label="Read-only filesystem"
			/>
		</div>
		<div class="flex items-start justify-between gap-3 rounded-lg border p-3">
			<div>
				<div class="flex items-center gap-2 text-sm font-medium">
					Spot machines
					{#if staged('spot')}
						<span class="size-1.5 rounded-full bg-amber-400"></span>
					{/if}
				</div>
				<p class="text-xs text-muted-foreground">
					{#if config.volume.mountPath}
						Not with a volume: its data would go with a machine the provider takes back.
					{:else}
						Can run on spot machines, which cost less but can be taken back at short notice. It then
						moves to another node.
					{/if}
				</p>
			</div>
			<Switch
				checked={!!config.deploy.spot && !config.volume.mountPath}
				disabled={!!config.volume.mountPath}
				onCheckedChange={(checked) => stage({ spot: checked })}
				aria-label="Spot machines"
			/>
		</div>
	</div>
	<Setting
		label="Cron schedule"
		for="deploy-cron"
		staged={staged('cronSchedule')}
		description="Run on a schedule instead of continuously, e.g. 0 * * * *"
	>
		<CommitInput
			id="deploy-cron"
			mono
			value={config.deploy.cronSchedule}
			onsave={(v) => stage({ cronSchedule: v })}
		/>
	</Setting>
	<Setting
		label="Run on"
		staged={staged('node')}
		description="Pin this service to one node, or let Tramline choose. A service with a volume always runs where its data is."
	>
		<Select.Root
			type="single"
			value={config.deploy.node ?? ANY_NODE}
			onValueChange={(v) => stage({ node: v === ANY_NODE ? null : v })}
		>
			<Select.Trigger class="w-full" aria-label="Run on">{nodeLabel}</Select.Trigger>
			<Select.Content>
				<Select.Item value={ANY_NODE}>Any node</Select.Item>
				{#each nodes as n (n.id)}
					<Select.Item value={n.id}>{n.name}{n.cordoned ? ' (cordoned)' : ''}</Select.Item>
				{/each}
			</Select.Content>
		</Select.Root>
	</Setting>
</section>
