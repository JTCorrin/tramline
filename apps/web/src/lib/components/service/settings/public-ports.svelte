<script lang="ts">
	import { api } from '#lib/api.js';
	import DocsLink from '#lib/components/docs/docs-link.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import {
		isLimited,
		PublicPort,
		type NodeSummary,
		type ServiceConfigPatch,
		type ServiceConfigView
	} from '@tramline/contracts';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import XIcon from '@lucide/svelte/icons/x';
	import Setting from '../setting.svelte';

	let { view, onstage }: { view: ServiceConfigView; onstage: (patch: ServiceConfigPatch) => void } =
		$props();

	const ports = $derived(view.effective.networking.publicPorts ?? []);
	const staged = $derived(
		view.applied !== null &&
			JSON.stringify(view.applied.networking.publicPorts ?? []) !== JSON.stringify(ports)
	);

	let nodes = $state<NodeSummary[]>([]);
	$effect(() => {
		api()
			.nodes.getAll()
			.then(
				(list) => (nodes = list),
				() => {}
			);
	});
	const nodeId = $derived(view.effective.deploy.node);
	const machine = $derived(nodes.find((n) => n.id === nodeId));
	/** Another machine the ports open on, which passes connections on to this one. */
	const frontId = $derived.by(() => {
		const id = view.effective.networking.publicPortsNode ?? null;
		return id === nodeId ? null : id;
	});
	const front = $derived(nodes.find((n) => n.id === frontId));
	/** The machine people connect to. */
	const outer = $derived(frontId ? front : machine);
	// `host:port`, or `[ipv6]:port`, which public ports don't open on
	const address = $derived(outer?.mesh?.endpoint?.match(/^([^[:]+):\d+$/)?.[1] ?? null);
	const contained = $derived(!machine?.containment || machine.containment.state === 'active');

	let adding = $state(false);
	let port = $state('');
	let target = $state('');
	let who = $state<'anyone' | 'some'>('anyone');
	let allow = $state('');
	let clientAddresses = $state(false);
	let error = $state<string | null>(null);
	const WHO = { anyone: 'Anyone', some: 'Only these addresses' };

	function start() {
		adding = true;
		port = '';
		target = '';
		who = 'anyone';
		allow = '';
		clientAddresses = false;
		error = null;
	}

	function add(event: SubmitEvent) {
		event.preventDefault();
		if (!port.trim()) {
			error = 'Enter a port';
			return;
		}
		const parsed = PublicPort.safeParse({
			port: Number(port),
			// the same port inside, unless it says otherwise
			target: Number(target.trim() || port),
			allow: who === 'anyone' ? ['0.0.0.0/0'] : allow.split(/[\s,]+/).filter(Boolean),
			...(frontId && clientAddresses ? { proxyProtocol: true } : {})
		});
		if (!parsed.success) {
			const issue = parsed.error.issues[0]!;
			error =
				issue.path[0] === 'allow' && issue.path.length > 1
					? 'Use IPv4 addresses or blocks, like 203.0.113.7 or 198.51.100.0/24'
					: issue.message;
			return;
		}
		if (ports.some((p) => p.port === parsed.data.port)) {
			error = `Port ${parsed.data.port} is already in the list`;
			return;
		}
		onstage({ networking: { publicPorts: [...ports, parsed.data] } });
		adding = false;
	}

	/** Only a port that opens on another machine can pass on client addresses. */
	const direct = () => ports.map(({ port, target, allow }) => ({ port, target, allow }));
	const runOn = (id: string) =>
		onstage({
			deploy: { node: id },
			...(id === view.effective.networking.publicPortsNode
				? { networking: { publicPortsNode: null, publicPorts: direct() } }
				: {})
		});
	const openOn = (id: string) =>
		onstage({
			networking:
				id === nodeId ? { publicPortsNode: null, publicPorts: direct() } : { publicPortsNode: id }
		});

	const remove = (gone: number) =>
		onstage({ networking: { publicPorts: ports.filter((p) => p.port !== gone) } });
</script>

<div class="space-y-3 rounded-lg border p-3" data-testid="public-ports">
	<div class="flex items-start justify-between gap-3">
		<div>
			<div class="flex items-center gap-2 text-sm font-medium">
				Public ports
				{#if staged}<span class="size-1.5 rounded-full bg-amber-400"></span>{/if}
			</div>
			<p class="text-xs text-muted-foreground">
				Open TCP ports to the internet for things that aren't websites, like mail. For a website,
				use a public domain. <DocsLink page="public-ports">How public ports work</DocsLink>
			</p>
		</div>
		{#if !adding}
			<Button variant="outline" size="sm" onclick={start}><PlusIcon /> Add port</Button>
		{/if}
	</div>

	{#if ports.length}
		<ul class="divide-y rounded-md border text-sm">
			{#each ports as p (p.port)}
				<li class="flex items-center justify-between gap-2 px-3 py-2" data-testid="public-port">
					<div class="min-w-0">
						<span class="font-mono">{p.port}</span>
						{#if p.target !== p.port}
							<span class="text-xs text-muted-foreground">to container port {p.target}</span>
						{/if}
						<p class="text-xs break-words text-muted-foreground">
							{isLimited(p) ? `Only ${p.allow.join(', ')}` : 'Anyone can connect'}{p.proxyProtocol
								? ', with a PROXY header'
								: ''}
						</p>
					</div>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={`Close port ${p.port}`}
						onclick={() => remove(p.port)}><XIcon /></Button
					>
				</li>
			{/each}
		</ul>
	{/if}

	{#if adding}
		<form class="space-y-3" onsubmit={add}>
			<div class="grid grid-cols-2 gap-3">
				<Setting label="Port" for="public-port" description="What people connect to.">
					<Input
						id="public-port"
						inputmode="numeric"
						placeholder="993"
						bind:value={port}
						autofocus
					/>
				</Setting>
				<Setting label="Container port" for="public-port-target" description="Same if left empty.">
					<Input
						id="public-port-target"
						inputmode="numeric"
						placeholder={port || '993'}
						bind:value={target}
					/>
				</Setting>
			</div>
			<Setting label="Who can connect" for="public-port-who">
				<Select.Root type="single" bind:value={who}>
					<Select.Trigger id="public-port-who" class="w-full" aria-label="Who can connect"
						>{WHO[who]}</Select.Trigger
					>
					<Select.Content>
						<Select.Item value="anyone">{WHO.anyone}</Select.Item>
						<Select.Item value="some">{WHO.some}</Select.Item>
					</Select.Content>
				</Select.Root>
			</Setting>
			{#if who === 'some'}
				<Setting
					label="Allowed addresses"
					for="public-port-allow"
					description="IPv4 addresses or blocks, separated by commas."
				>
					<Input
						id="public-port-allow"
						class="font-mono text-xs"
						placeholder="203.0.113.7, 198.51.100.0/24"
						bind:value={allow}
					/>
				</Setting>
			{/if}
			{#if frontId}
				<div class="flex items-start justify-between gap-3">
					<div>
						<p class="text-sm font-medium">Pass on client addresses</p>
						<p class="text-xs text-muted-foreground">
							Starts each connection with a PROXY protocol header. Turn it on only if the service
							expects one on this container port. Otherwise every client seems to come from
							Tramline.
						</p>
					</div>
					<Switch bind:checked={clientAddresses} aria-label="Pass on client addresses" />
				</div>
			{/if}
			{#if error}<p class="text-xs text-destructive" role="alert">{error}</p>{/if}
			<div class="flex justify-end gap-2">
				<Button variant="ghost" size="sm" type="button" onclick={() => (adding = false)}
					>Cancel</Button
				>
				<Button size="sm" type="submit">Add</Button>
			</div>
		</form>
	{/if}

	{#if ports.length}
		<Setting
			label="Machine"
			for="public-ports-machine"
			staged={view.applied !== null && view.applied.deploy.node !== nodeId}
			description="The service runs on this machine."
		>
			<Select.Root type="single" value={nodeId ?? ''} onValueChange={runOn}>
				<Select.Trigger id="public-ports-machine" class="w-full" aria-label="Machine">
					{nodeId ? (machine?.name ?? 'A removed node') : 'Choose a machine'}
				</Select.Trigger>
				<Select.Content>
					{#each nodes as n (n.id)}<Select.Item value={n.id}>{n.name}</Select.Item>{/each}
				</Select.Content>
			</Select.Root>
		</Setting>
		{#if nodeId && (frontId || nodes.length > 1)}
			<Setting
				label="Ports open on"
				for="public-ports-front"
				staged={view.applied !== null &&
					(view.applied.networking.publicPortsNode ?? null) !==
						(view.effective.networking.publicPortsNode ?? null)}
				description="Another machine can take the connections and pass them on, encrypted: a small public server in front of one at home, say."
			>
				<Select.Root type="single" value={frontId ?? nodeId} onValueChange={openOn}>
					<Select.Trigger id="public-ports-front" class="w-full" aria-label="Ports open on">
						{frontId ? (front?.name ?? 'A removed node') : 'The same machine'}
					</Select.Trigger>
					<Select.Content>
						<Select.Item value={nodeId}>The same machine</Select.Item>
						{#each nodes.filter((n) => n.id !== nodeId) as n (n.id)}
							<Select.Item value={n.id}>{n.name}</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</Setting>
		{/if}
		{#if outer}
			<div class="space-y-1 text-xs text-muted-foreground" data-testid="public-ports-notes">
				{#if address}
					<p>
						Once deployed, connect to <code class="font-mono">{address}</code>.
					</p>
				{/if}
				{#if !outer.features.includes(frontId ? 'port-forwarding' : 'public-ports')}
					<p class="text-amber-500">
						{outer.name}'s agent can't {frontId
							? 'open ports for services on other machines'
							: 'open public ports'} yet. Update it on the Nodes page.
					</p>
				{/if}
				{#if !frontId && !contained && ports.some(isLimited)}
					<p class="text-amber-500">
						{outer.name} can't limit who connects, because its firewall isn't active. The service won't
						start there until it is.
					</p>
				{/if}
				{#if outer.publicPorts.by === 'manual'}
					<p>
						If the provider or your router has a firewall in front of {outer.name}, let these ports
						through there too.
					</p>
				{:else if outer.publicPorts.error}
					<p class="text-amber-500">
						Tramline couldn't change {outer.name}'s ports in its provider's firewall, and will try
						again. {outer.publicPorts.error}
					</p>
				{:else}
					<p>Tramline opens these ports in the provider's firewall as well.</p>
				{/if}
			</div>
		{/if}
	{/if}
</div>
