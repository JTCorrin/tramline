import { z } from 'zod';
import {
	AdapterError,
	defineAdapter,
	type NodeSpec,
	type Offer,
	type ProviderNode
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
 * `edgeCalls` every `setEdge` call, in order, and `diskCalls` every
 * `resizeDisk` call; machines start with 40 GB disks (`disks`). `extraOffers`
 * are sizes it offers in fake-1 besides Small and GPU.
 */
export function fakeAdapter(
	options: {
		onCreate?: (spec: NodeSpec, node: ProviderNode) => void;
		extraOffers?: Omit<Offer, 'region'>[];
	} = {}
) {
	const machines = new Map<string, ProviderNode & { spec: NodeSpec }>();
	const edges = new Set<string>();
	const edgeCalls: { id: string; open: boolean }[] = [];
	const diskCalls: { id: string; sizeGb: number }[] = [];
	const disks = new Map<string, number>();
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
			diskResize: true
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
		}
	});
	return { adapter, machines, edges, edgeCalls, diskCalls, disks };
}
