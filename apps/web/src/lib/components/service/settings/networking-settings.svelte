<script lang="ts">
	import DocsLink from '#lib/components/docs/docs-link.svelte';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import type {
		CanvasService,
		ServiceConfig,
		ServiceConfigPatch,
		ServiceConfigView
	} from '@tramline/contracts';
	import type { Snippet } from 'svelte';
	import CommitInput from '../commit-input.svelte';
	import Setting from '../setting.svelte';
	import PublicPorts from './public-ports.svelte';

	let {
		service,
		environmentName,
		view,
		onstage,
		networking
	}: {
		service: CanvasService;
		environmentName: string;
		view: ServiceConfigView;
		onstage: (patch: ServiceConfigPatch) => void;
		networking?: Snippet;
	} = $props();

	const config = $derived(view.effective);
	const staged = (key: keyof ServiceConfig['networking']) =>
		view.applied !== null && view.applied.networking[key] !== config.networking[key];
	const stage = (values: Partial<ServiceConfig['networking']>) => onstage({ networking: values });
	const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9-]/g, '-');
	const toNumber = (value: string | null) => (value === null ? null : Number(value));
	const splitList = (value: string | null) =>
		(value ?? '')
			.split(/[\s,]+/)
			.map((entry) => entry.trim())
			.filter(Boolean);
</script>

<section class="scroll-mt-4 space-y-4" id="settings-networking">
	<div class="flex items-center justify-between">
		<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Networking</h3>
		<DocsLink page="networking">Ways to reach a service</DocsLink>
	</div>
	<Setting
		label="Port"
		for="net-port"
		staged={staged('port')}
		description="The port your service listens on. Exposed to it as $PORT."
	>
		<CommitInput
			id="net-port"
			type="number"
			placeholder="8080"
			value={config.networking.port}
			onsave={(v) => stage({ port: toNumber(v) })}
		/>
	</Setting>
	{#if config.networking.port && (config.networking.privatePort || config.networking.publicPorts?.length)}
		<div class="flex items-center justify-between gap-4 rounded-lg border p-3">
			<div>
				<div class="flex items-center gap-2 text-sm font-medium">
					Only for other services
					{#if staged('privatePort')}
						<span class="size-1.5 rounded-full bg-amber-400"></span>
					{/if}
				</div>
				<p class="text-xs text-muted-foreground">
					For a port that isn't a website: no domain leads to it, and its own domains are just for
					its certificate.
				</p>
			</div>
			<Switch
				checked={!!config.networking.privatePort}
				onCheckedChange={(checked) => stage({ privatePort: checked })}
				aria-label="Only for other services"
			/>
		</div>
	{/if}
	<div class="flex items-center justify-between gap-4 rounded-lg border p-3">
		<div>
			<div class="flex items-center gap-2 text-sm font-medium">
				Public domain
				{#if staged('publicDomain')}
					<span class="size-1.5 rounded-full bg-amber-400"></span>
				{/if}
			</div>
			<p class="text-xs text-muted-foreground">
				{config.networking.privatePort
					? 'Its port is only for other services.'
					: 'Generate a public HTTPS URL on deploy.'}
			</p>
		</div>
		<Switch
			checked={config.networking.publicDomain && !config.networking.privatePort}
			disabled={config.networking.privatePort}
			onCheckedChange={(checked) => stage({ publicDomain: checked })}
			aria-label="Public domain"
		/>
	</div>
	<p class="text-xs text-muted-foreground">
		Private address: <code class="font-mono"
			>{slug(service.name)}.{slug(environmentName)}.tramline.internal</code
		>
	</p>
	{#if service.kind === 'database' && service.icon === 'postgres'}
		<div class="space-y-3 rounded-lg border p-3" data-testid="tcp-proxy">
			<div class="flex items-start justify-between gap-3">
				<div>
					<div class="flex items-center gap-2 text-sm font-medium">
						TCP proxy
						{#if staged('tcpProxy') || staged('tcpAllowlist')}
							<span class="size-1.5 rounded-full bg-amber-400"></span>
						{/if}
					</div>
					<p class="text-xs text-muted-foreground">
						Connect from outside Tramline, over TLS only, from the addresses you list. The
						database's own TLS secures the connection end to end.
					</p>
				</div>
				<Switch
					checked={config.networking.tcpProxy}
					onCheckedChange={(checked) => stage({ tcpProxy: checked })}
					aria-label="TCP proxy"
				/>
			</div>
			{#if config.networking.tcpProxy}
				<Setting
					label="Allowed addresses"
					for="tcp-allowlist"
					description="IP addresses or CIDR blocks, separated by commas. 0.0.0.0/0 lets anyone try to connect."
				>
					<CommitInput
						id="tcp-allowlist"
						mono
						placeholder="203.0.113.7, 198.51.100.0/24"
						value={config.networking.tcpAllowlist.join(', ') || null}
						onsave={(v) => stage({ tcpAllowlist: splitList(v) })}
					/>
				</Setting>
				{#if service.tcpProxy}
					<p class="text-xs text-muted-foreground" data-testid="tcp-proxy-address">
						Connect to <code class="font-mono">{service.tcpProxy}</code> with
						<code class="font-mono">sslmode=require</code>, e.g.
						<code class="font-mono break-all"
							>postgresql://USER:PASSWORD@{service.tcpProxy}/DATABASE?sslmode=require</code
						>
					</p>
				{:else}
					<p class="text-xs text-muted-foreground">The address appears once this is deployed.</p>
				{/if}
			{/if}
		</div>
	{/if}
	{#if service.kind !== 'database' && service.kind !== 'bucket'}
		<PublicPorts {view} {onstage} />
	{/if}
	<Setting
		label="Private networks"
		for="private-networks"
		staged={staged('privateNetworks')}
		description="Containers can't reach your LAN, the mesh, other environments or the node itself. List the private addresses or blocks this service may reach, e.g. a NAS, separated by commas. The cloud metadata endpoint never opens."
	>
		<CommitInput
			id="private-networks"
			mono
			placeholder="None"
			value={(config.networking.privateNetworks ?? []).join(', ') || null}
			onsave={(v) => stage({ privateNetworks: splitList(v) })}
		/>
	</Setting>
	{@render networking?.()}
</section>
