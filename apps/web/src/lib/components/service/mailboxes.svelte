<script lang="ts">
	import { api } from '#lib/api.js';
	import { copyText } from '#lib/clipboard.js';
	import DocsLink from '#lib/components/docs/docs-link.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { confirmAction } from '#lib/confirm.js';
	import { reportError } from '#lib/forms.js';
	import type { ChangedMail, ChangeMail, MailSettings } from '@tramline/contracts';

	/** Who has a mailbox on a mail server, and its aliases. Changes are staged, as anywhere. */
	let {
		serviceId,
		environmentId,
		version,
		track
	}: {
		serviceId: string;
		environmentId: string;
		version: number;
		/** Tells the canvas that this change is its own. */
		track: (request: Promise<ChangedMail>) => Promise<ChangedMail>;
	} = $props();

	const client = api();
	let mail = $state<MailSettings | null>(null);
	let busy = $state(false);
	/** A password just generated, shown until another is or it's dismissed. */
	let made = $state<{ address: string; password: string } | null>(null);

	let address = $state('');
	let password = $state('');
	let from = $state('');
	let to = $state('');

	$effect(() => {
		void version;
		let current = true;
		client.services.mail(serviceId, environmentId).then((m) => {
			if (current) mail = m;
		}, reportError);
		return () => (current = false);
	});

	const STAGED = {
		added: 'Added on deploy',
		password: 'New password on deploy',
		removed: 'Removed on deploy'
	} as const;
	const staged = $derived(
		!!mail && (mail.aliasesStaged || mail.mailboxes.some((m) => m.staged !== null))
	);

	async function change(input: ChangeMail) {
		busy = true;
		try {
			const { password: generated, ...settings } = await track(
				client.services.changeMail(serviceId, environmentId, input)
			);
			mail = settings;
			if (generated && 'address' in input) made = { address: input.address, password: generated };
			return true;
		} catch (error) {
			reportError(error);
			return false;
		} finally {
			busy = false;
		}
	}

	async function add(event: SubmitEvent) {
		event.preventDefault();
		if (await change({ action: 'add', address, password: password || undefined })) {
			address = '';
			password = '';
		}
	}

	async function reset(who: string) {
		const accepted = await confirmAction({
			title: `Reset the password of ${who}?`,
			description:
				'A new one is generated for you to pass on. The old one stops working when you deploy, in every mail app that uses it.',
			confirmLabel: 'Reset password'
		});
		if (accepted) await change({ action: 'password', address: who });
	}

	async function remove(who: string) {
		const accepted = await confirmAction({
			title: `Remove ${who}?`,
			description:
				'From the next deploy, they can’t sign in, and mail to them is refused. The mail they have stays on the volume, and is there again if you add the same address.',
			confirmLabel: 'Remove mailbox',
			destructive: true
		});
		if (!accepted) return;
		if ((await change({ action: 'remove', address: who })) && made?.address === who) made = null;
	}

	async function addAlias(event: SubmitEvent) {
		event.preventDefault();
		const people = to.split(/[\s,]+/).filter(Boolean);
		if (await change({ action: 'alias', from, to: people })) from = to = '';
	}
</script>

{#if mail}
	<div class="space-y-6 text-sm" data-testid="mailboxes">
		<section class="space-y-3">
			<div class="flex items-center justify-between">
				<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
					Mailboxes
				</h3>
				<DocsLink page="mail">Run a mail server</DocsLink>
			</div>
			{#if made}
				<div
					class="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3"
					data-testid="new-password"
				>
					<p class="font-medium">
						Copy the password for {made.address} now; it won't be shown again.
					</p>
					<div class="flex gap-2">
						<Input
							readonly
							value={made.password}
							class="font-mono text-xs"
							aria-label="Generated password"
						/>
						<Button variant="outline" onclick={() => copyText(made!.password, 'Password copied')}>
							Copy
						</Button>
						<Button variant="ghost" onclick={() => (made = null)}>Done</Button>
					</div>
				</div>
			{/if}
			<ul class="divide-y rounded-lg border">
				{#each mail.mailboxes as box (box.address)}
					<li class="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="mailbox">
						<span
							class="min-w-0 flex-1 truncate font-mono"
							class:line-through={box.staged === 'removed'}>{box.address}</span
						>
						{#if box.staged}
							<Badge variant="outline" class="text-amber-600 dark:text-amber-400"
								>{STAGED[box.staged]}</Badge
							>
						{/if}
						{#if box.staged !== 'removed'}
							<Button variant="ghost" size="sm" disabled={busy} onclick={() => reset(box.address)}>
								Reset password
							</Button>
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								aria-label="Remove {box.address}"
								onclick={() => remove(box.address)}>Remove</Button
							>
						{/if}
						{#if box.postmaster}
							<p class="w-full text-xs text-muted-foreground">
								Also gets mail for postmaster@ and abuse@, unless they're aliases below.
							</p>
						{/if}
					</li>
				{/each}
			</ul>
			{#each mail.unreadable as key (key)}
				<p class="text-xs text-amber-600 dark:text-amber-400">
					The variable <code class="font-mono">{key}</code> isn't an address, a space and a password,
					so the server skips it.
				</p>
			{/each}
			<form class="flex flex-wrap gap-2" onsubmit={add}>
				<Input
					aria-label="New address"
					placeholder="ann@example.com"
					class="min-w-40 flex-1 font-mono"
					autocomplete="off"
					required
					bind:value={address}
				/>
				<Input
					aria-label="Password (optional)"
					type="password"
					placeholder="Generated if empty"
					class="min-w-40 flex-1"
					autocomplete="new-password"
					bind:value={password}
				/>
				<Button type="submit" variant="outline" disabled={busy}>Add mailbox</Button>
			</form>
		</section>

		<section class="space-y-3">
			<div>
				<h3 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Aliases</h3>
				<p class="text-xs text-muted-foreground">
					Addresses without a mailbox, whose mail goes to one or more people.
				</p>
			</div>
			{#if mail.aliases.length}
				<ul class="divide-y rounded-lg border">
					{#each mail.aliases as alias (alias.from)}
						<li class="flex items-center gap-2 px-3 py-2" data-testid="mail-alias">
							<span class="min-w-0 flex-1 font-mono break-all">
								{alias.from} <span class="text-muted-foreground">→ {alias.to.join(', ')}</span>
							</span>
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								aria-label="Remove {alias.from}"
								onclick={() => change({ action: 'alias', from: alias.from, to: [] })}>Remove</Button
							>
						</li>
					{/each}
				</ul>
			{/if}
			<form class="flex flex-wrap gap-2" onsubmit={addAlias}>
				<Input
					aria-label="Alias"
					placeholder="info@example.com"
					class="min-w-40 flex-1 font-mono"
					autocomplete="off"
					required
					bind:value={from}
				/>
				<Input
					aria-label="Goes to"
					placeholder="ann@example.com, bob@example.com"
					class="min-w-40 flex-1 font-mono"
					autocomplete="off"
					required
					bind:value={to}
				/>
				<Button type="submit" variant="outline" disabled={busy}>Save alias</Button>
			</form>
		</section>

		{#if staged}
			<p class="text-xs text-amber-600 dark:text-amber-400">
				These changes take effect when you deploy. The mail server is away for a few seconds then,
				and no mail is lost.
			</p>
		{/if}

		<section class="space-y-1 text-xs text-muted-foreground">
			<h3 class="font-semibold tracking-wide uppercase">For mail apps</h3>
			<p>
				Server <code class="font-mono">{mail.hostname}</code>, with SSL/TLS: IMAP on port 993 and
				SMTP on port 465. The username is the whole address.
			</p>
			{#if mail.webmail}
				<p>
					Or in a browser, at
					<a
						class="underline underline-offset-2"
						href={mail.webmail}
						target="_blank"
						rel="external noreferrer">{mail.webmail}</a
					>.
				</p>
			{/if}
		</section>
	</div>
{/if}
