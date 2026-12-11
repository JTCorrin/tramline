<script lang="ts" module>
	/** An account whose adapter can make buckets, as the dialog offers it. */
	export interface StorageAccount {
		id: string;
		name: string;
		adapterName: string;
		keyScope: 'service' | 'bucket' | 'account';
		encryptedAtRest: boolean;
		note: string | null;
	}
</script>

<script lang="ts">
	import { api } from '#lib/api.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { reportError } from '#lib/forms.js';
	import { cn } from '#lib/utils.js';
	import type { AdapterRegion, BucketStorage } from '@tramline/contracts';

	let {
		accounts = $bindable(),
		oncreate
	}: {
		/** Open while set: the accounts a bucket could live on, besides self-hosted. */
		accounts: StorageAccount[] | undefined;
		oncreate: (storage: BucketStorage | undefined) => Promise<unknown>;
	} = $props();

	const SELF_HOSTED = 'self-hosted';
	let where = $state(SELF_HOSTED);
	let regions = $state<AdapterRegion[]>([]);
	let region = $state('');
	let loading = $state(false);
	let pending = $state(false);

	const account = $derived(accounts?.find((a) => a.id === where) ?? null);

	$effect(() => {
		const id = account?.id;
		regions = [];
		region = '';
		if (!id) return;
		loading = true;
		api()
			.adapters.storageRegions(id)
			.then((list) => {
				if (account?.id !== id) return;
				regions = list;
				region = list[0]?.id ?? '';
			}, reportError)
			.finally(() => (loading = false));
	});

	const whereLabel = $derived(
		account ? `${account.name} · ${account.adapterName}` : 'Self-hosted, on one of your nodes'
	);
	const regionLabel = $derived(regions.find((r) => r.id === region)?.name ?? 'Choose a region');

	const KEYS: Record<StorageAccount['keyScope'], string> = {
		service: 'Each service that uses it gets a key of its own, which reaches this bucket only.',
		bucket:
			'Shared key: the services that use it share one key, which reaches this bucket only. The provider allows only a few keys per bucket.',
		account:
			"Shared key: every service using a bucket on this account gets the account's one key, which reaches all its buckets. The provider can't limit a key to one bucket."
	};

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		pending = true;
		try {
			await oncreate(account ? { accountId: account.id, region } : undefined);
			accounts = undefined;
			where = SELF_HOSTED;
		} catch (error) {
			reportError(error);
		} finally {
			pending = false;
		}
	}
</script>

<Dialog.Root bind:open={() => accounts !== undefined, (open) => !open && (accounts = undefined)}>
	<Dialog.Content class="sm:max-w-md" data-testid="bucket-dialog">
		<form onsubmit={submit}>
			<Dialog.Header>
				<Dialog.Title>Add a bucket</Dialog.Title>
				<Dialog.Description>
					S3-compatible storage. Each environment gets a bucket of its own.
				</Dialog.Description>
			</Dialog.Header>
			<Field.Group class="py-4">
				<Field.Field>
					<Field.Label>Where it lives</Field.Label>
					<Select.Root type="single" bind:value={where}>
						<Select.Trigger class="w-full" aria-label="Where it lives">{whereLabel}</Select.Trigger>
						<Select.Content>
							<Select.Item value={SELF_HOSTED}>Self-hosted, on one of your nodes</Select.Item>
							{#each accounts ?? [] as a (a.id)}
								<Select.Item value={a.id}>{a.name} · {a.adapterName}</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
					<Field.Description>
						{#if account}
							<span
								class={cn(account.keyScope !== 'service' && 'text-amber-700 dark:text-amber-400')}
								data-testid="bucket-key-scope">{KEYS[account.keyScope]}</span
							>
							{account.encryptedAtRest
								? 'The provider encrypts what it stores.'
								: "The provider doesn't encrypt what it stores."}
						{:else}
							Garage, run like a database on one of your nodes, its data on a volume. It's as
							encrypted as that node's disk.
						{/if}
					</Field.Description>
					{#if account?.note}
						<Field.Description data-testid="bucket-storage-note">{account.note}</Field.Description>
					{/if}
				</Field.Field>
				{#if account}
					<Field.Field>
						<Field.Label>Region</Field.Label>
						<Select.Root type="single" bind:value={region}>
							<Select.Trigger class="w-full" aria-label="Region" disabled={loading}>
								{loading ? 'Loading regions…' : regionLabel}
							</Select.Trigger>
							<Select.Content>
								{#each regions as r (r.id)}
									<Select.Item value={r.id}>{r.name}</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
						<Field.Description>Where the bucket is made. It can't move later.</Field.Description>
					</Field.Field>
				{/if}
			</Field.Group>
			<Dialog.Footer>
				<Button type="submit" disabled={pending || (!!account && !region)}>Add bucket</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
