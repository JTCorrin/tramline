<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { reportError } from '#lib/forms.js';
	import type { InstallAdmin } from '@tramline/client';
	import { toast } from 'svelte-sonner';

	let {
		awaitingSetup,
		canManage,
		admins = $bindable()
	}: {
		awaitingSetup: boolean;
		canManage: boolean;
		admins: InstallAdmin[];
	} = $props();

	let setupToken = $state('');
	let adminEmail = $state('');

	async function claim(event: SubmitEvent) {
		event.preventDefault();
		try {
			await api().install.claim(setupToken);
			toast.success('You are now this install’s admin');
			await invalidateAll();
			admins = await api().install.admins();
		} catch (error) {
			reportError(error);
		}
	}

	async function grant(event: SubmitEvent) {
		event.preventDefault();
		try {
			admins = await api().install.grant(adminEmail);
			adminEmail = '';
		} catch (error) {
			reportError(error);
		}
	}

	async function revoke(userId: string) {
		try {
			admins = await api().install.revoke(userId);
		} catch (error) {
			reportError(error);
		}
	}
</script>

{#if awaitingSetup}
	<Card.Root data-testid="claim-install">
		<Card.Header>
			<Card.Title>Claim this install</Card.Title>
			<Card.Description>
				Nobody manages this install's nodes yet. The server wrote a one-time setup token to
				<code>setup-token</code> in its data directory (and said where in its log); paste it here to become
				the install admin.
			</Card.Description>
		</Card.Header>
		<Card.Content>
			<form class="flex gap-2" onsubmit={claim}>
				<Input
					bind:value={setupToken}
					class="font-mono text-xs"
					placeholder="tlsetup_…"
					aria-label="Setup token"
					required
				/>
				<Button type="submit">Claim</Button>
			</form>
		</Card.Content>
	</Card.Root>
{/if}

{#if canManage}
	<Card.Root data-testid="install-admins">
		<Card.Header>
			<Card.Title>Install admins</Card.Title>
			<Card.Description>
				They add, drain and remove nodes for every organization on this install.
			</Card.Description>
		</Card.Header>
		<Card.Content class="space-y-3">
			<ul class="divide-y rounded-lg border text-sm">
				{#each admins as admin (admin.userId)}
					<li class="flex items-center gap-3 px-3 py-2">
						<span class="font-medium">{admin.name}</span>
						<span class="text-xs text-muted-foreground">{admin.email}</span>
						{#if admins.length > 1}
							<Button class="ml-auto" size="sm" variant="ghost" onclick={() => revoke(admin.userId)}
								>Remove</Button
							>
						{/if}
					</li>
				{/each}
			</ul>
			<form class="flex gap-2" onsubmit={grant}>
				<Input
					type="email"
					bind:value={adminEmail}
					placeholder="Email of someone with an account"
					aria-label="New admin's email"
					required
				/>
				<Button type="submit" variant="outline">Add admin</Button>
			</form>
		</Card.Content>
	</Card.Root>
{/if}
