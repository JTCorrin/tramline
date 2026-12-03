<script lang="ts">
	import { untrack } from 'svelte';
	import { api } from '#lib/api.js';
	import { copyText } from '#lib/clipboard.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import { timeAgo } from '#lib/format.js';
	import { defaultOffer, formatMemory, tooSmall } from '#lib/offers.js';
	import Loader2Icon from '@lucide/svelte/icons/loader-2';
	import type {
		AdapterAccount,
		AdapterOffer,
		AdapterRegion,
		CreatedJoinToken,
		PublicAccess
	} from '@tramline/contracts';
	import { toast } from 'svelte-sonner';

	let {
		open = $bindable(false),
		accounts,
		initialSource = 'manual',
		access = null,
		onprovisioned
	}: {
		open?: boolean;
		accounts: AdapterAccount[];
		initialSource?: string;
		access?: PublicAccess | null;
		onprovisioned: () => void;
	} = $props();

	const MANUAL = 'manual';
	let source = $state(MANUAL);
	let name = $state('');
	let startCordoned = $state(false);
	let joining = $state<CreatedJoinToken | null>(null);
	let regions = $state<AdapterRegion[]>([]);
	let region = $state('');
	let offers = $state<AdapterOffer[]>([]);
	let offer = $state('');
	let busy = $state(false);

	const account = $derived(accounts.find((a) => a.id === source));

	const unreachable = $derived.by(() => {
		if (!account || !access) return null;
		const tunnel = access.tunnel;
		if (tunnel && tunnel.status !== 'healthy' && tunnel.status !== 'degraded') {
			return `The Cloudflare tunnel isn't connected, so new machines can't reach Tramline. Start its connector first.`;
		}
		if (!access.agentUrl) {
			return `New machines will connect to ${location.origin}. Machines in a cloud can't reach that unless it's public; set up a Public Access Tunnel first.`;
		}
		return null;
	});

	// only on opening: the page refreshes its props while the dialog is open, and reading them
	// here would reset the form (and what was typed into it) on every refresh
	$effect(() => {
		if (!open) return;
		untrack(() => {
			name = '';
			startCordoned = false;
			joining = null;
			const target =
				initialSource && (initialSource === MANUAL || accounts.some((a) => a.id === initialSource))
					? initialSource
					: (accounts[0]?.id ?? MANUAL);
			void choose(target);
		});
	});

	async function choose(value: string) {
		source = value;
		regions = [];
		offers = [];
		region = '';
		offer = '';
		if (value === MANUAL) return;
		try {
			regions = await api().adapters.regions(value);
			if (regions[0]) await chooseRegion(regions[0].id);
		} catch (error) {
			reportError(error);
		}
	}

	async function chooseRegion(value: string) {
		region = value;
		offer = '';
		try {
			offers = await api().adapters.offers(source, value);
			offer = defaultOffer(offers);
		} catch (error) {
			reportError(error);
		}
	}

	const DEAR_HOURLY = 0.25;
	async function confirmCost() {
		const chosen = offers.find((o) => o.id === offer);
		if (!chosen?.hourly || (!chosen.gpu && chosen.hourly < DEAR_HOURLY)) return true;
		const monthly = Math.round(chosen.hourly * 730);
		return confirmAction({
			title: `Create ${chosen.name}?`,
			description: `${chosen.name} costs $${chosen.hourly.toFixed(2)} an hour (about $${monthly.toLocaleString()} a month) for as long as it runs, whether or not anything uses it.`,
			confirmLabel: 'Create machine'
		});
	}

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (source !== MANUAL && !(await confirmCost())) return;
		busy = true;
		try {
			if (source === MANUAL) {
				joining = await api().nodes.join({ name: name.trim(), cordoned: startCordoned });
			} else {
				const started = await api().adapters.provision({
					account: source,
					name: name.trim(),
					region,
					offer,
					cordoned: startCordoned
				});
				toast.success(`Creating ${started.name}. It appears on the canvas once it has enrolled.`);
				open = false;
				onprovisioned();
			}
			name = '';
		} catch (error) {
			reportError(error);
		} finally {
			busy = false;
		}
	}

	const describe = (o: AdapterOffer) =>
		[
			o.name,
			`${o.vcpus} vCPU`,
			formatMemory(o.memoryMb),
			o.gpu ? `${o.gpu.count}× ${o.gpu.model}` : null,
			o.hourly !== null ? `$${o.hourly.toFixed(3)}/h` : null
		]
			.filter(Boolean)
			.join(' · ');
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg" data-testid="provision-machine-dialog">
		<Dialog.Header>
			<Dialog.Title>
				{account ? `Add machine on ${account.name}` : 'Add a manual machine'}
			</Dialog.Title>
			<Dialog.Description>
				{account
					? 'Tramline provisions the machine and enrolls its agent automatically.'
					: 'Any Linux machine with Docker. Run the one-time command on it as root.'}
			</Dialog.Description>
		</Dialog.Header>

		{#if joining}
			<div class="space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3.5 text-sm">
				<p class="font-medium">
					Run this on the new machine. The token works once and expires {timeAgo(
						joining.expiresAt
					)}.
				</p>
				<div class="flex gap-2">
					<Input
						readonly
						value={joining.command}
						class="font-mono text-xs"
						data-testid="join-command"
					/>
					<Button variant="outline" onclick={() => copyText(joining!.command)}>Copy</Button>
				</div>
				<p class="text-xs text-muted-foreground">
					It installs nothing but the agent, which runs as a container with access to the Docker
					socket. Read the script first with <code
						>curl -fsSL {new URL(joining.command.split(' ')[2]!).origin}/install.sh</code
					>.
				</p>
				<Dialog.Footer>
					<Button onclick={() => (open = false)}>Done</Button>
				</Dialog.Footer>
			</div>
		{:else}
			<form class="space-y-4 pt-2" onsubmit={submit}>
				{#if accounts.length}
					<Field.Field>
						<Field.Label for="dialog-node-source">Machine</Field.Label>
						<Select.Root type="single" value={source} onValueChange={choose}>
							<Select.Trigger id="dialog-node-source" class="w-full" aria-label="Machine">
								{account ? `New machine on ${account.name}` : 'One I already have'}
							</Select.Trigger>
							<Select.Content>
								<Select.Item value={MANUAL}>One I already have</Select.Item>
								{#each accounts as option (option.id)}
									<Select.Item value={option.id}>New machine on {option.name}</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
					</Field.Field>
				{/if}

				<Field.Field>
					<Field.Label for="dialog-node-name">Name</Field.Label>
					<Input id="dialog-node-name" placeholder="hetzner-1" bind:value={name} required />
				</Field.Field>

				{#if account}
					<Field.Field>
						<Field.Label for="dialog-node-region">Region</Field.Label>
						<Select.Root type="single" value={region} onValueChange={chooseRegion}>
							<Select.Trigger id="dialog-node-region" class="w-full" aria-label="Region">
								{regions.find((r) => r.id === region)?.name ?? 'Loading…'}
							</Select.Trigger>
							<Select.Content>
								{#each regions as option (option.id)}
									<Select.Item value={option.id}>{option.name}</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
					</Field.Field>

					<Field.Field>
						<Field.Label for="dialog-node-size">Size</Field.Label>
						<Select.Root type="single" value={offer} onValueChange={(value) => (offer = value)}>
							<Select.Trigger id="dialog-node-size" class="w-full" aria-label="Size">
								{offers.find((o) => o.id === offer)
									? describe(offers.find((o) => o.id === offer)!)
									: offers.length
										? 'Choose…'
										: 'No sizes here'}
							</Select.Trigger>
							<Select.Content>
								{#each offers as option (option.id)}
									<Select.Item value={option.id}>{describe(option)}</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
						{#if tooSmall(offers.find((o) => o.id === offer))}
							<Field.Description class="text-amber-600 dark:text-amber-400" data-testid="too-small">
								{tooSmall(offers.find((o) => o.id === offer))}
							</Field.Description>
						{/if}
					</Field.Field>
				{/if}

				<Field.Field>
					<label
						class="flex items-center gap-2 text-sm"
						title="The node joins but runs nothing until you uncordon it"
					>
						<Switch bind:checked={startCordoned} aria-label="Start cordoned" />
						Start cordoned
					</label>
					<Field.Description>
						Adds the node without placing any services on it until you uncordon it.
					</Field.Description>
				</Field.Field>

				{#if unreachable}
					<p
						class="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs"
						data-testid="unreachable"
					>
						{unreachable}
					</p>
				{/if}

				<Dialog.Footer>
					<Button variant="ghost" type="button" onclick={() => (open = false)}>Cancel</Button>
					<Button type="submit" disabled={busy || (!!account && !offer)}>
						{#if busy}
							<Loader2Icon class="size-4 animate-spin" />
							{account ? 'Creating machine…' : 'Creating…'}
						{:else}
							{account ? 'Create machine' : 'Create join command'}
						{/if}
					</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
