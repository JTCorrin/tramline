import { z } from 'zod';
import {
	AdapterError,
	defineAdapter,
	type KeyScope,
	type MachinePort,
	type NodeSpec,
	type Offer,
	type ProviderNode,
	type StorageKey,
	type StoragePrices
} from './contract';

/** The token the fake adapter accepts. */
export const FAKE_TOKEN = 'fake-token';

const credentials = z.object({
	apiToken: z.string().min(1).meta({ title: 'API token', secret: true, placeholder: FAKE_TOKEN }),
	project: z.string().min(1).default('default').meta({ description: 'Where its machines go' })
});

/**
 * An in-memory adapter for tests: it creates machines that exist only in
 * its state. `onCreate` can play the part of the machine booting and
 * enrolling. `edges` holds the machines whose TCP 80 and 443 are open, and
 * `edgeCalls` every `setEdge` call, in order, `ports` each machine's public
 * ports, `portCalls` every `setPorts` call, and `diskCalls` every
 * `resizeDisk` call; machines start with 40 GB disks (`disks`). `restartCalls`
 * lists the machines `restart` was asked to restart, in order, and
 * `resizeCalls` every `resize`, which records the new size on the machine's
 * `spec.offer`. `extraOffers`
 * are sizes it offers in fake-1 besides Small and GPU. Its object storage
 * keeps `buckets` (whose `objects` tests can set) and `keys`, each limited to
 * one bucket (or, with `keyScope: 'account'`, one key for all); `storageCalls` lists
 * every storage call, in order. Its storage prices are `storagePrices`, which
 * tests can change (null: it doesn't know).
 */
export function fakeAdapter(
	options: {
		onCreate?: (spec: NodeSpec, node: ProviderNode) => void;
		extraOffers?: Omit<Offer, 'region'>[];
		/**
		 * How its storage hands out keys: one per service (the default), one per
		 * bucket, or the account's one key, the same every time.
		 */
		keyScope?: KeyScope;
	} = {}
) {
	const machines = new Map<string, ProviderNode & { spec: NodeSpec }>();
	const edges = new Set<string>();
	const edgeCalls: { id: string; open: boolean }[] = [];
	const ports = new Map<string, MachinePort[]>();
	const portCalls: { id: string; ports: MachinePort[] }[] = [];
	const diskCalls: { id: string; sizeGb: number }[] = [];
	const disks = new Map<string, number>();
	const restartCalls: string[] = [];
	const resizeCalls: { id: string; offer: string }[] = [];
	const buckets = new Map<string, { region: string; objects: number; bytes: number }>();
	/** With `keyScope: 'account'`, the key every bucket gets; a test can replace it. */
	const accountKey: StorageKey = {
		id: 'fake-account-key',
		accessKeyId: 'FAKEACCOUNTKEY',
		secretAccessKey: 'fake-account-secret'
	};
	const keys = new Map<string, StorageKey & { bucket: string }>();
	const storageCalls: string[] = [];
	const storagePrices: { current: StoragePrices | null } = {
		current: {
			unit: 'GB',
			storedPerUnitMonth: 0.02,
			egressPerUnit: 0.01,
			source: 'https://storage.fake.invalid/pricing'
		}
	};
	let seq = 0;
	const check = async (creds: z.infer<typeof credentials>) => {
		if (creds.apiToken !== FAKE_TOKEN) throw new AdapterError('The API token was rejected');
	};
	const strip = ({ spec: _spec, ...node }: ProviderNode & { spec: NodeSpec }): ProviderNode => node;

	const adapter = defineAdapter({
		meta: {
			id: 'fake',
			name: 'Fake cloud',
			icon: 'flask-conical',
			description: 'Machines that exist only in memory, for tests'
		},
		credentials,
		capabilities: {
			spot: true,
			arch: ['amd64'],
			autoProvision: true,
			gpus: true,
			inventory: true,
			edgePorts: true,
			publicPorts: true,
			diskResize: true,
			restart: true,
			resize: { shrink: true, growsDisk: false, addressMayChange: true }
		},
		validate: check,
		async listRegions(creds) {
			await check(creds);
			return [{ id: 'fake-1', name: 'Fake Region 1' }];
		},
		async listOffers(creds, region) {
			await check(creds);
			if (region !== 'fake-1') return [];
			return [
				{
					id: 'small',
					region,
					name: 'Small',
					vcpus: 2,
					memoryMb: 4096,
					diskGb: 40,
					arch: 'amd64',
					gpu: null,
					hourly: 0.01,
					spotHourly: 0.004,
					egressPerGb: 0.01
				},
				{
					id: 'gpu',
					region,
					name: 'GPU',
					vcpus: 8,
					memoryMb: 65_536,
					diskGb: 200,
					arch: 'amd64',
					gpu: { model: 'NVIDIA L4', count: 1, vramGb: 24 },
					hourly: 0.8,
					spotHourly: null,
					egressPerGb: 0.01
				},
				...(options.extraOffers ?? []).map((o) => ({ ...o, region }))
			];
		},
		async createNode(creds, spec) {
			await check(creds);
			const offer = (await adapter.listOffers(creds, spec.region)).find((o) => o.id === spec.offer);
			if (!offer) throw new AdapterError(`No size ${spec.offer} in ${spec.region}`);
			if (spec.spot && offer.spotHourly === null) {
				throw new AdapterError(`${offer.name} has no spot machines`);
			}
			const machine = {
				id: `fake-${++seq}`,
				name: spec.name,
				region: spec.region,
				status: 'provisioning' as const,
				address: `198.51.100.${seq}`,
				instructions: null,
				spec
			};
			machines.set(machine.id, machine);
			options.onCreate?.(spec, strip(machine));
			return strip(machine);
		},
		async getNode(creds, id) {
			await check(creds);
			const machine = machines.get(id);
			return machine ? strip(machine) : null;
		},
		async listNodes(creds) {
			await check(creds);
			return [...machines.values()].map(strip);
		},
		async destroyNode(creds, id) {
			await check(creds);
			machines.delete(id);
			edges.delete(id);
			ports.delete(id);
		},
		async setPorts(creds, id, open) {
			await check(creds);
			portCalls.push({ id, ports: structuredClone(open) });
			if (!machines.has(id)) {
				if (open.length) throw new AdapterError(`There is no machine ${id}`);
				return;
			}
			if (open.length) ports.set(id, structuredClone(open));
			else ports.delete(id);
		},
		async setEdge(creds, id, open) {
			await check(creds);
			edgeCalls.push({ id, open });
			// a machine that's gone has nothing open
			if (!machines.has(id)) {
				if (open) throw new AdapterError(`There is no machine ${id}`);
				return;
			}
			if (open) edges.add(id);
			else edges.delete(id);
		},
		async resizeDisk(creds, id, sizeGb) {
			await check(creds);
			diskCalls.push({ id, sizeGb });
			if (!machines.has(id)) throw new AdapterError(`There is no machine ${id}`);
			const now = disks.get(id) ?? 40;
			if (sizeGb <= now) {
				throw new AdapterError(`${id}'s disk is already ${now} GB, and a disk can only grow`);
			}
			disks.set(id, sizeGb);
		},
		async restart(creds, id) {
			await check(creds);
			if (!machines.has(id)) throw new AdapterError(`There is no machine ${id}`);
			restartCalls.push(id);
		},
		async resize(creds, id, offer) {
			await check(creds);
			const machine = machines.get(id);
			if (!machine) throw new AdapterError(`There is no machine ${id}`);
			const size = (await adapter.listOffers(creds, machine.region ?? '')).find(
				(o) => o.id === offer
			);
			if (!size) throw new AdapterError(`No size ${offer} in ${machine.region}`);
			resizeCalls.push({ id, offer });
			machine.spec = { ...machine.spec, offer };
		},
		storage: {
			keyScope: options.keyScope ?? 'service',
			encryptedAtRest: true,
			async listRegions(creds) {
				await check(creds);
				return [{ id: 'fake-1', name: 'Fake Region 1' }];
			},
			endpoint: (region) => `https://${region}.storage.fake.invalid`,
			async createBucket(creds, bucket) {
				await check(creds);
				storageCalls.push(`create ${bucket.name}`);
				if (!buckets.has(bucket.name)) {
					buckets.set(bucket.name, { region: bucket.region, objects: 0, bytes: 0 });
				}
			},
			async emptyBucket(creds, bucket) {
				await check(creds);
				storageCalls.push(`empty ${bucket.name}`);
				const found = buckets.get(bucket.name);
				if (found) Object.assign(found, { objects: 0, bytes: 0 });
			},
			async deleteBucket(creds, bucket) {
				await check(creds);
				storageCalls.push(`delete ${bucket.name}`);
				if (buckets.get(bucket.name)?.objects) {
					throw new AdapterError(`${bucket.name} isn't empty`);
				}
				buckets.delete(bucket.name);
			},
			async issueKey(creds, bucket, name) {
				await check(creds);
				storageCalls.push(`issue ${bucket.name} ${name}`);
				if (!buckets.has(bucket.name)) throw new AdapterError(`There is no bucket ${bucket.name}`);
				if (options.keyScope === 'account') return { ...accountKey };
				const n = ++seq;
				const key = {
					id: `fake-key-${n}`,
					accessKeyId: `FAKEKEY${String(n).padStart(6, '0')}`,
					secretAccessKey: `fake-secret-${n}-${bucket.name}`
				};
				keys.set(key.id, { ...key, bucket: bucket.name });
				return key;
			},
			async revokeKey(creds, bucket, keyId) {
				await check(creds);
				storageCalls.push(`revoke ${bucket.name} ${keyId}`);
				// the account's key stays: other buckets use it
				keys.delete(keyId);
			},
			async usage(creds, bucket) {
				await check(creds);
				const found = buckets.get(bucket.name);
				if (!found) throw new AdapterError(`There is no bucket ${bucket.name}`);
				return { objects: found.objects, bytes: found.bytes };
			},
			async prices() {
				return storagePrices.current;
			}
		}
	});
	return {
		adapter,
		machines,
		edges,
		edgeCalls,
		ports,
		portCalls,
		diskCalls,
		disks,
		restartCalls,
		resizeCalls,
		buckets,
		keys,
		storageCalls,
		storagePrices,
		accountKey
	};
}
