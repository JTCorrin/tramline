import {
	credentialFields,
	fakeAdapter,
	type ComputeAdapter,
	type NodeSpec
} from '@tramline/adapter-sdk';
import { aws } from '@tramline/adapter-aws';
import { azure } from '@tramline/adapter-azure';
import { digitalocean } from '@tramline/adapter-digitalocean';
import { gcp } from '@tramline/adapter-gcp';
import { hetzner } from '@tramline/adapter-hetzner';
import { lambda } from '@tramline/adapter-lambda';
import { lightsail } from '@tramline/adapter-lightsail';
import { linode } from '@tramline/adapter-linode';
import { manual } from '@tramline/adapter-manual';
import { proxmox } from '@tramline/adapter-proxmox';
import { vultr } from '@tramline/adapter-vultr';
import type { AdapterInfo } from '@tramline/contracts';

/**
 * The compute adapters this install offers. Each is a package implementing
 * the adapter contract; nothing outside it knows about any one provider.
 */
const adapters = new Map<string, ComputeAdapter>(
	[manual, proxmox, gcp, azure, aws, hetzner, digitalocean, vultr, lambda, lightsail, linode].map(
		(adapter) => [adapter.meta.id, adapter as ComputeAdapter]
	)
);

/** Adds an adapter: the fake one for tests (TRAMLINE_FAKE_ADAPTER), say. */
export function registerAdapter(adapter: ComputeAdapter) {
	adapters.set(adapter.meta.id, adapter);
}

/**
 * The in-memory fake adapter, offered when TRAMLINE_FAKE_ADAPTER=1 (tests
 * only). `onCreate` can play the machine booting and enrolling.
 */
export function registerFakeAdapter(onCreate?: (spec: NodeSpec) => void) {
	if (!adapters.has('fake')) registerAdapter(fakeAdapter({ onCreate }).adapter as ComputeAdapter);
}

export function getAdapter(id: string) {
	return adapters.get(id);
}

export function listAdapters(): AdapterInfo[] {
	return [...adapters.values()].map((adapter) => ({
		...adapter.meta,
		capabilities: adapter.capabilities,
		fields: credentialFields(adapter.credentials),
		storage: adapter.storage
			? {
					keyScope: adapter.storage.keyScope,
					encryptedAtRest: adapter.storage.encryptedAtRest,
					note: adapter.storage.note ?? null
				}
			: null
	}));
}
