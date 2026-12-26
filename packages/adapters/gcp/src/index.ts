import {
	AdapterError,
	cloudInit,
	defineAdapter,
	DISK_HINT,
	maybeMade,
	resizeStopped,
	type Offer,
	type ProviderNode,
	type Region,
	sanitizeMachineName,
	portSources
} from '@tramline/adapter-sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
	GcpClient,
	GoogleError,
	TOKEN_URI,
	unanswered,
	type ClientOptions,
	type Operation,
	type ServiceAccountKey
} from './client';
import { forgetRules, portsTag, setRules } from './firewall';
import { loadRates, PREMIUM_EGRESS_PER_GB, priceOf, type RateTable } from './prices';
import { gcpStorage } from './storage';

/**
 * Google Compute Engine: one VM per node, from an Ubuntu image (which runs
 * cloud-init from the `user-data` metadata key). VMs get a public address,
 * no service account of their own, and the `tramline` label and network
 * tag; the adapter only ever deletes VMs with the label. A firewall rule
 * opens the mesh port (UDP 51820) to VMs with the tag. An edge node also gets
 * the `tramline-edge` tag, which another rule opens TCP 80 and 443 to, and a VM
 * whose services have public ports a tag and rules of its own (see firewall.ts). A spot
 * node is a Spot VM, which Google deletes rather than stops when it takes it back.
 *
 * A region is offered as a whole; the VM goes in its first zone that has
 * the machine type and room for it. See docs/adapters/gcp.md for the roles.
 *
 * Prices come from the Cloud Billing catalog (see prices.ts). It needs the
 * Cloud Billing API on in the project; without it, or if the catalog can't be
 * read for any other reason, offers are listed with unknown prices.
 */

export const LABEL = 'tramline';
export const MESH_PORT = 51820;
/** The network tag of VMs that serve public domains, and the ports it opens. */
export const EDGE_TAG = 'tramline-edge';
export const EDGE_PORTS = ['80', '443'];
/** The label a Spot VM also gets, so it can be told apart in the console. */
export const SPOT_LABEL = 'tramline-spot';
/**
 * Makes a Spot VM. Google only allows TERMINATE and no automatic restart for
 * one; DELETE means a reclaimed VM is gone, so getNode returns null.
 */
export const SPOT_SCHEDULING = {
	provisioningModel: 'SPOT',
	instanceTerminationAction: 'DELETE',
	automaticRestart: false,
	onHostMaintenance: 'TERMINATE'
};
export const DEFAULT_IMAGE = 'projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64';
/** The address Google's metadata server gives the VM's first public interface. */
export const METADATA_ADDRESS =
	'curl -fsS --max-time 5 -H Metadata-Flavor:Google http://169.254.169.254/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip';

const GCP_NAME = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

function parseKey(json: string): ServiceAccountKey | null {
	try {
		const key = JSON.parse(json) as Partial<ServiceAccountKey> & { type?: string };
		if (key.type !== 'service_account' || !key.project_id || !key.client_email) return null;
		if (!GCP_NAME.test(key.project_id)) return null;
		if (key.token_uri && key.token_uri !== TOKEN_URI) return null;
		if (!key.private_key?.includes('PRIVATE KEY')) return null;
		return key as ServiceAccountKey;
	} catch {
		return null;
	}
}

const credentials = z.object({
	serviceAccountKey: z
		.string()
		.refine((json) => parseKey(json) !== null, {
			message: 'Paste the whole JSON key file of a service account'
		})
		.meta({
			title: 'Service account key (JSON)',
			description:
				'From IAM & Admin → Service Accounts → Keys → Add key → JSON. The account needs Compute Instance Admin (v1), and Compute Security Admin to open the mesh port, edge nodes’ TCP 80 and 443, and services’ public ports.',
			secret: true,
			multiline: true,
			placeholder: '{ "type": "service_account", … }'
		}),
	project: z.string().regex(GCP_NAME, 'Use a valid Google Cloud project ID').optional().meta({
		title: 'Project ID',
		description: 'Defaults to the key’s own project'
	}),
	network: z
		.string()
		.regex(GCP_NAME, 'Use a valid VPC network name')
		.default('default')
		.meta({ description: 'The VPC network new VMs join' }),
	image: z.string().default(DEFAULT_IMAGE).meta({
		description: 'A boot image or image family with cloud-init, e.g. Ubuntu’s'
	}),
	diskGb: z.coerce
		.number()
		.int()
		.min(10)
		.max(4096)
		.default(40)
		.meta({ title: 'Disk size (GB)', description: DISK_HINT }),
	openMeshPort: z
		.boolean()
		.default(true)
		.meta({
			title: 'Open the mesh port',
			description: `Adds a firewall rule letting other nodes reach these VMs on UDP ${MESH_PORT}. Needs Compute Security Admin.`
		})
});

export type GcpCredentials = z.infer<typeof credentials>;

/**
 * General-purpose sizes worth offering, up to 16 vCPUs. GPU machines come with 7d.
 * e2-micro is in the free tier in us-central1, us-east1 and us-west1.
 */
const SIZE =
	/^(e2-(micro|small|medium|standard-\d+|highmem-\d+|highcpu-\d+)|(n2|n2d|n4|c3|c4)-standard-\d+)$/;
const MAX_VCPUS = 16;

/** Where each region is, since the API only has its name. */
const PLACES: Record<string, string> = {
	'africa-south1': 'Johannesburg',
	'asia-east1': 'Taiwan',
	'asia-east2': 'Hong Kong',
	'asia-northeast1': 'Tokyo',
	'asia-northeast2': 'Osaka',
	'asia-northeast3': 'Seoul',
	'asia-south1': 'Mumbai',
	'asia-south2': 'Delhi',
	'asia-southeast1': 'Singapore',
	'asia-southeast2': 'Jakarta',
	'australia-southeast1': 'Sydney',
	'australia-southeast2': 'Melbourne',
	'europe-central2': 'Warsaw',
	'europe-north1': 'Finland',
	'europe-southwest1': 'Madrid',
	'europe-west1': 'Belgium',
	'europe-west2': 'London',
	'europe-west3': 'Frankfurt',
	'europe-west4': 'Netherlands',
	'europe-west6': 'Zurich',
	'europe-west8': 'Milan',
	'europe-west9': 'Paris',
	'europe-west10': 'Berlin',
	'europe-west12': 'Turin',
	'me-central1': 'Doha',
	'me-west1': 'Tel Aviv',
	'northamerica-northeast1': 'Montréal',
	'northamerica-northeast2': 'Toronto',
	'southamerica-east1': 'São Paulo',
	'southamerica-west1': 'Santiago',
	'us-central1': 'Iowa',
	'us-east1': 'South Carolina',
	'us-east4': 'Virginia',
	'us-east5': 'Columbus',
	'us-south1': 'Dallas',
	'us-west1': 'Oregon',
	'us-west2': 'Los Angeles',
	'us-west3': 'Salt Lake City',
	'us-west4': 'Las Vegas'
};

interface Instance {
	name: string;
	zone: string;
	status: string;
	labels?: Record<string, string>;
	tags?: { items?: string[]; fingerprint?: string };
	networkInterfaces?: { network?: string; accessConfigs?: { natIP?: string }[] }[];
	disks?: { boot?: boolean; source?: string; diskSizeGb?: string }[];
	machineType?: string;
	scheduling?: { provisioningModel?: string };
	guestAccelerators?: unknown[];
}

interface MachineType {
	name: string;
	guestCpus: number;
	memoryMb: number;
	deprecated?: unknown;
}

const last = (url: string) => url.split('/').pop()!;
const regionOf = (zone: string) => zone.replace(/-[a-z]$/, '');

/** GCE names: lowercase letters, digits and hyphens, starting with a letter, at most 63. */
export function instanceName(node: string) {
	return sanitizeMachineName(node, { maxLength: 63, fallback: 'tl', requireLetterStart: true });
}

function toNode(vm: Instance): ProviderNode {
	const zone = last(vm.zone);
	return {
		id: `${zone}/${vm.name}`,
		name: vm.name,
		region: regionOf(zone),
		status:
			vm.status === 'RUNNING'
				? 'running'
				: ['PROVISIONING', 'STAGING', 'REPAIRING'].includes(vm.status)
					? 'provisioning'
					: ['STOPPING', 'STOPPED', 'SUSPENDING', 'SUSPENDED', 'TERMINATED'].includes(vm.status)
						? 'stopped'
						: 'unknown',
		address: vm.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP ?? null,
		instructions: null
	};
}

/** `zone/name`, as `createNode` returns it. */
function splitId(id: string) {
	const match = id.match(/^([a-z0-9-]+)\/([a-z][a-z0-9-]{0,62})$/);
	if (!match) throw new AdapterError(`${id} isn't a GCP machine ID (zone/name)`);
	return { zone: match[1]!, name: match[2]! };
}

/** Zone-level shortages worth trying the next zone for. */
const SHORTAGES = new Set([
	'ZONE_RESOURCE_POOL_EXHAUSTED',
	'ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS'
]);

/** A read rate table is good for a day; a failed read is retried after ten minutes. */
export const PRICES_TTL_MS = 24 * 60 * 60_000;
export const PRICES_RETRY_MS = 10 * 60_000;
/** Reading the whole catalog gives up after this. */
const PRICES_LOAD_MS = 5 * 60_000;

export interface GcpOptions extends ClientOptions {
	/**
	 * How long listOffers waits for prices before listing them as unknown. The
	 * read carries on, and later calls get its prices.
	 */
	priceWaitMs?: number;
	/** How long, and how often, issuing a bucket key waits for its new service account; tests make it fast. */
	keySettleMs?: number;
	keyPollMs?: number;
}

export function gcpAdapter(options: GcpOptions = {}) {
	const client = (creds: GcpCredentials) => {
		const key = parseKey(creds.serviceAccountKey);
		if (!key) throw new AdapterError('The service account key isn’t a valid JSON key');
		return new GcpClient({ ...key, project_id: creds.project || key.project_id }, options);
	};

	// list prices are the same for everyone, so one table serves every account and region
	let rates: { table: RateTable; expiresAt: number } | null = null;
	const failedUntil = new Map<string, number>();
	const loading = new Map<string, Promise<RateTable | null>>();

	/** The rate table, or null when prices are unknown; never throws. */
	async function ratesFor(api: GcpClient): Promise<RateTable | null> {
		if (rates && rates.expiresAt > Date.now()) return rates.table;
		if ((failedUntil.get(api.project) ?? 0) > Date.now()) return null;
		let load = loading.get(api.project);
		if (!load) {
			load = loadRates(api, Date.now() + PRICES_LOAD_MS)
				.then(
					(table) => {
						rates = { table, expiresAt: Date.now() + PRICES_TTL_MS };
						failedUntil.delete(api.project);
						return table;
					},
					() => {
						failedUntil.set(api.project, Date.now() + PRICES_RETRY_MS);
						return null;
					}
				)
				.finally(() => loading.delete(api.project));
			loading.set(api.project, load);
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const waited = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), options.priceWaitMs ?? 30_000);
		});
		try {
			return await Promise.race([load, waited]);
		} finally {
			clearTimeout(timer);
		}
	}

	async function zonesIn(api: GcpClient, region: string) {
		let zones: string[];
		try {
			const found = await api.get<{ zones?: string[] }>(`regions/${encodeURIComponent(region)}`);
			zones = (found.zones ?? []).map(last).sort();
		} catch (error) {
			if (error instanceof GoogleError && error.status === 404) {
				throw new AdapterError(`There is no region called ${region}`);
			}
			throw error;
		}
		if (!zones.length) throw new AdapterError(`There is no usable zone in ${region}`);
		return zones;
	}

	async function find(api: GcpClient, id: string) {
		const { zone, name } = splitId(id);
		try {
			return await api.get<Instance>(`zones/${zone}/instances/${name}`);
		} catch (error) {
			if (error instanceof GoogleError && error.status === 404) return null;
			throw error;
		}
	}

	/** A VM Tramline created; throws when it's gone, or someone else's. */
	async function owned(api: GcpClient, id: string) {
		const vm = await find(api, id);
		if (!vm) throw new AdapterError(`There is no VM ${id}`);
		if (!vm.labels?.[LABEL]) {
			throw new AdapterError(`${vm.name} wasn't created by Tramline, so it was left alone`);
		}
		return vm;
	}

	/**
	 * Adds a network tag to a VM, or takes it off. Tags are replaced as a whole;
	 * Google refuses that when they changed since they were read, so they're read again.
	 * https://docs.cloud.google.com/compute/docs/reference/rest/v1/instances/setTags
	 */
	async function setTag(api: GcpClient, id: string, tag: string, on: boolean) {
		const { zone, name } = splitId(id);
		for (let attempt = 1; ; attempt++) {
			const vm = await find(api, id);
			if (!vm) {
				if (on) throw new AdapterError(`There is no VM ${id}`);
				return;
			}
			const items = vm.tags?.items ?? [];
			if (items.includes(tag) === on) return;
			try {
				await api.wait(
					await api.call('POST', `zones/${zone}/instances/${name}/setTags`, {
						items: on ? [...items, tag] : items.filter((t) => t !== tag),
						fingerprint: vm.tags?.fingerprint
					})
				);
				return;
			} catch (error) {
				if (!(error instanceof GoogleError && error.status === 412) || attempt === 3) throw error;
			}
		}
	}

	/** A firewall rule, created the first time; there is one of each per network. */
	async function ensureRule(
		api: GcpClient,
		rule: { name: string; description: string; network: string; allowed: unknown[]; tag: string },
		forbidden: (error: unknown) => unknown
	) {
		const name = rule.name.slice(0, 63);
		try {
			await api.get(`global/firewalls/${encodeURIComponent(name)}`);
			return;
		} catch (error) {
			if (!(error instanceof GoogleError && error.status === 404)) throw forbidden(error);
		}
		try {
			await api.wait(
				await api.call('POST', 'global/firewalls', {
					name,
					description: rule.description,
					network: `global/networks/${rule.network}`,
					direction: 'INGRESS',
					allowed: rule.allowed,
					sourceRanges: ['0.0.0.0/0'],
					targetTags: [rule.tag]
				})
			);
		} catch (error) {
			if (error instanceof GoogleError && error.reason === 'alreadyExists') return;
			throw forbidden(error);
		}
	}

	/** Lets nodes reach each other's mesh port. */
	const ensureFirewall = (api: GcpClient, creds: GcpCredentials) =>
		ensureRule(
			api,
			{
				name: `tramline-mesh-${creds.network}`,
				description: 'Tramline: nodes reach each other’s WireGuard mesh',
				network: creds.network,
				allowed: [{ IPProtocol: 'udp', ports: [String(MESH_PORT)] }],
				tag: LABEL
			},
			firewallError
		);

	/** Lets the internet reach edge nodes' Caddy, and nothing else on them. */
	const ensureEdgeFirewall = (api: GcpClient, network: string) =>
		ensureRule(
			api,
			{
				name: `tramline-edge-${network}`,
				description: 'Tramline: edge nodes serve public domains',
				network,
				allowed: [{ IPProtocol: 'tcp', ports: EDGE_PORTS }],
				tag: EDGE_TAG
			},
			(error) =>
				error instanceof GoogleError && error.status === 403
					? new AdapterError(
							`The service account can’t manage firewall rules, so TCP 80 and 443 can’t be opened. Give it Compute Security Admin, or allow TCP 80 and 443 to VMs tagged “${EDGE_TAG}” yourself.`
						)
					: error
		);

	const firewallError = (error: unknown) =>
		error instanceof GoogleError && error.status === 403
			? new AdapterError(
					`The service account can’t manage firewall rules, so the mesh port can’t be opened. Give it Compute Security Admin, or turn off “Open the mesh port” and allow UDP ${MESH_PORT} to VMs tagged “${LABEL}” yourself.`
				)
			: error;

	async function listRegions(creds: GcpCredentials): Promise<Region[]> {
		const api = client(creds);
		const items: { name: string; status: string }[] = [];
		let page: string | undefined;
		let pages = 0;
		do {
			if (++pages > 200) throw new AdapterError('GCP regions listing exceeded 200 pages');
			const res = await api.get<{
				items?: { name: string; status: string }[];
				nextPageToken?: string;
			}>(`regions${page ? `?pageToken=${encodeURIComponent(page)}` : ''}`);
			items.push(...(res.items ?? []));
			page = res.nextPageToken;
		} while (page);
		return items
			.filter((r) => r.status === 'UP')
			.map((r) => ({
				id: r.name,
				name: PLACES[r.name] ? `${r.name} (${PLACES[r.name]})` : r.name
			}))
			.sort((a, b) => a.id.localeCompare(b.id));
	}

	const adapter = defineAdapter({
		meta: {
			id: 'gcp',
			name: 'Google Cloud',
			icon: 'cloud',
			description: 'Compute Engine VMs in your Google Cloud project'
		},
		credentials,
		capabilities: {
			spot: true,
			spotNotice: 'gcp-metadata',
			arch: ['amd64'],
			autoProvision: true,
			gpus: false,
			inventory: true,
			edgePorts: true,
			publicPorts: true,
			diskResize: true,
			restart: true,
			// a stopped VM gives up an ephemeral external IP, and gets a new one as it starts
			resize: { shrink: true, growsDisk: false, addressMayChange: true }
		},

		async validate(creds) {
			const api = client(creds);
			await api.get(`zones?maxResults=1`);
			await api
				.get(`global/networks/${encodeURIComponent(creds.network)}`)
				.catch((error: unknown) => {
					if (error instanceof GoogleError && error.status === 404) {
						throw new AdapterError(`Project ${api.project} has no network called ${creds.network}`);
					}
					throw error;
				});
			if (creds.openMeshPort) {
				await api
					.get(`global/firewalls/${encodeURIComponent(`tramline-mesh-${creds.network}`)}`)
					.catch((error: unknown) => {
						if (error instanceof GoogleError && error.status === 404) return;
						throw firewallError(error);
					});
			}
		},

		listRegions,

		storage: gcpStorage({
			client,
			listRegions,
			now: () => new Date(),
			settleMs: options.keySettleMs,
			pollMs: options.keyPollMs
		}),

		async listOffers(creds, region): Promise<Offer[]> {
			const api = client(creds);
			const table = ratesFor(api);
			const [zone] = await zonesIn(api, region);
			const items: MachineType[] = [];
			let page: string | undefined;
			let pages = 0;
			do {
				if (++pages > 200) throw new AdapterError('GCP machineTypes listing exceeded 200 pages');
				const res = await api.get<{ items?: MachineType[]; nextPageToken?: string }>(
					`zones/${zone}/machineTypes?maxResults=500${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`
				);
				items.push(...(res.items ?? []));
				page = res.nextPageToken;
			} while (page);
			const prices = await table;
			return items
				.filter((m) => SIZE.test(m.name) && !m.deprecated && m.guestCpus <= MAX_VCPUS)
				.sort(
					(a, b) =>
						a.guestCpus - b.guestCpus || a.memoryMb - b.memoryMb || a.name.localeCompare(b.name)
				)
				.map((m) => ({
					id: m.name,
					region,
					name: m.name,
					vcpus: m.guestCpus,
					memoryMb: m.memoryMb,
					diskGb: creds.diskGb,
					arch: 'amd64',
					gpu: null,
					hourly: prices && priceOf(prices, m, region, 'OnDemand'),
					// from the "Spot Preemptible" SKUs; null when the catalog has none for the family
					spotHourly: prices && priceOf(prices, m, region, 'Preemptible'),
					// a published constant, so known even when the catalog isn't
					egressPerGb: PREMIUM_EGRESS_PER_GB
				}));
		},

		async createNode(creds, spec) {
			const api = client(creds);
			const name = instanceName(spec.name);
			if (creds.openMeshPort) await ensureFirewall(api, creds);
			const userData = cloudInit({
				url: spec.install.url,
				token: spec.install.token,
				publicAddress: METADATA_ADDRESS
			});
			let lastError: unknown = null;
			for (const zone of await zonesIn(api, spec.region)) {
				// not every size is in every zone
				const offered = await api
					.get(`zones/${zone}/machineTypes/${encodeURIComponent(spec.offer)}`)
					.then(
						() => true,
						(error: unknown) => {
							if (error instanceof GoogleError && error.status === 404) return false;
							throw error;
						}
					);
				if (!offered) continue;
				const body = {
					name,
					description: `Tramline node ${spec.name}`,
					machineType: `zones/${zone}/machineTypes/${spec.offer}`,
					labels: { [LABEL]: 'node', ...(spec.spot ? { [SPOT_LABEL]: 'true' } : {}) },
					tags: { items: [LABEL] },
					disks: [
						{
							boot: true,
							autoDelete: true,
							initializeParams: {
								sourceImage: creds.image,
								diskSizeGb: String(creds.diskGb),
								diskType: `zones/${zone}/diskTypes/pd-balanced`
							}
						}
					],
					networkInterfaces: [
						{
							network: `global/networks/${creds.network}`,
							accessConfigs: [{ type: 'ONE_TO_ONE_NAT', name: 'External NAT' }]
						}
					],
					metadata: { items: [{ key: 'user-data', value: userData }] },
					// the VM needs no Google Cloud access of its own
					serviceAccounts: [],
					shieldedInstanceConfig: { enableSecureBoot: true, enableVtpm: true },
					// a Spot VM Google takes back is deleted, disk and all, rather than stopped
					...(spec.spot ? { scheduling: SPOT_SCHEDULING } : {})
				};
				// asked again with the same ID, Google answers with the same operation
				const insert = `zones/${zone}/instances?requestId=${randomUUID()}`;
				let accepted = false;
				try {
					const operation = await api
						.call<Operation>('POST', insert, body)
						.catch((error: unknown) => {
							if (unanswered(error)) return api.call<Operation>('POST', insert, body);
							throw error;
						});
					accepted = true;
					await api.wait(operation);
					return {
						id: `${zone}/${name}`,
						name,
						region: spec.region,
						status: 'provisioning' as const,
						address: null,
						instructions: null
					};
				} catch (error) {
					if (error instanceof GoogleError && error.reason === 'alreadyExists') {
						throw new AdapterError(`Project ${api.project} already has a VM called ${name}`);
					}
					const shortage =
						error instanceof GoogleError && !!error.reason && SHORTAGES.has(error.reason);
					const unknown = unanswered(error);
					if (!shortage && !(accepted && unknown)) {
						throw unknown ? maybeMade(error, name) : error;
					}
					// a VM that failed for lack of room may still have been recorded, and one whose
					// progress couldn't be followed may be running
					const gone = await api.call('DELETE', `zones/${zone}/instances/${name}`).then(
						() => true,
						(failed: unknown) => failed instanceof GoogleError && failed.status === 404
					);
					if (!shortage) throw gone ? error : maybeMade(error, name);
					lastError = error;
				}
			}
			if (!lastError) throw new AdapterError(`No zone in ${spec.region} offers ${spec.offer}`);
			throw new AdapterError(
				`No zone in ${spec.region} has room for a ${spec.offer} right now (${lastError instanceof Error ? lastError.message : String(lastError)}). Try another size or region.`
			);
		},

		async getNode(creds, id) {
			const vm = await find(client(creds), id);
			return vm && vm.labels?.[LABEL] ? toNode(vm) : null;
		},

		async listNodes(creds) {
			const api = client(creds);
			const vms: Instance[] = [];
			let page: string | undefined;
			let pages = 0;
			do {
				if (++pages > 200) throw new AdapterError('GCP instances listing exceeded 200 pages');
				const res = await api.get<{
					items?: Record<string, { instances?: Instance[] }>;
					nextPageToken?: string;
				}>(
					`aggregated/instances?maxResults=500${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`
				);
				vms.push(...Object.values(res.items ?? {}).flatMap((scope) => scope.instances ?? []));
				page = res.nextPageToken;
			} while (page);
			return vms
				.filter((vm) => vm.labels?.[LABEL])
				.map(toNode)
				.sort((a, b) => a.id.localeCompare(b.id));
		},

		async destroyNode(creds, id) {
			const api = client(creds);
			const vm = await find(api, id);
			if (vm && !vm.labels?.[LABEL]) {
				throw new AdapterError(`${vm.name} wasn't created by Tramline, so it was left alone`);
			}
			if (vm) {
				const { zone, name } = splitId(id);
				try {
					await api.wait(await api.call('DELETE', `zones/${zone}/instances/${name}`));
				} catch (error) {
					if (!(error instanceof GoogleError && error.status === 404)) throw error;
				}
			}
			// also for a VM Google took back, or whose rules an earlier call couldn't delete
			await forgetRules(api, id, !!vm?.tags?.items?.includes(portsTag(id)));
		},

		async setEdge(creds, id, open) {
			const api = client(creds);
			const vm = await find(api, id);
			if (!vm) {
				// a machine that's gone has nothing open
				if (open) throw new AdapterError(`There is no VM ${id}`);
				return;
			}
			if (!vm.labels?.[LABEL]) {
				throw new AdapterError(`${vm.name} wasn't created by Tramline, so it was left alone`);
			}
			const network = last(vm.networkInterfaces?.[0]?.network ?? creds.network);
			if (open) await ensureEdgeFirewall(api, network);
			const items = vm.tags?.items ?? [];
			if (items.includes(EDGE_TAG) === open) return;
			const { zone, name } = splitId(id);
			// the fingerprint makes Google refuse it if the tags changed since they were read
			await api.wait(
				await api.call('POST', `zones/${zone}/instances/${name}/setTags`, {
					items: open ? [...items, EDGE_TAG] : items.filter((tag) => tag !== EDGE_TAG),
					fingerprint: vm.tags?.fingerprint
				})
			);
		},

		async setPorts(creds, id, ports) {
			const api = client(creds);
			const wanted = portSources(ports);
			const vm = await find(api, id);
			if (!vm) {
				// a machine that's gone has nothing open
				if (wanted.length) throw new AdapterError(`There is no VM ${id}`);
				await forgetRules(api, id, false);
				return;
			}
			if (!vm.labels?.[LABEL]) {
				throw new AdapterError(`${vm.name} wasn't created by Tramline, so it was left alone`);
			}
			const network = last(vm.networkInterfaces?.[0]?.network ?? creds.network);
			// the tag comes last when opening and goes first when closing, so rules a VM
			// of the same name left behind never apply to this one
			if (!wanted.length) await setTag(api, id, portsTag(id), false);
			await setRules(api, { id, network }, wanted);
			if (wanted.length) await setTag(api, id, portsTag(id), true);
		},

		async resizeDisk(creds, id, sizeGb) {
			const api = client(creds);
			const vm = await owned(api, id);
			const boot = vm.disks?.find((d) => d.boot);
			if (!boot?.source) throw new AdapterError(`${vm.name} has no boot disk Tramline can see`);
			const now = Number(boot.diskSizeGb ?? 0);
			if (now && sizeGb <= now) {
				throw new AdapterError(`${vm.name}'s disk is already ${now} GB, and a disk can only grow`);
			}
			const { zone, name } = splitId(id);
			await api.wait(
				await api.call('POST', `zones/${zone}/disks/${last(boot.source)}/resize`, {
					sizeGb: String(sizeGb)
				})
			);
			// Ubuntu's cloud image grows its root filesystem to fill the disk as it boots
			await api.wait(await api.call('POST', `zones/${zone}/instances/${name}/reset`));
		},
		// stop, set the machine type, start; the boot disk stays as it is
		// https://cloud.google.com/compute/docs/instances/changing-machine-type-of-stopped-instance
		async resize(creds, id, offer) {
			const api = client(creds);
			const vm = await owned(api, id);
			const { zone, name } = splitId(id);
			if (!SIZE.test(offer)) throw new AdapterError(`There is no size ${offer} in ${zone}`);
			if (vm.scheduling?.provisioningModel === 'SPOT') {
				throw new AdapterError(`${vm.name} is a Spot VM; add a node of the size you want instead`);
			}
			if (vm.guestAccelerators?.length) {
				throw new AdapterError(`${vm.name} has a GPU, so its machine type is left as it is`);
			}
			// checked before the VM is stopped
			const type = await api
				.get<MachineType>(`zones/${zone}/machineTypes/${encodeURIComponent(offer)}`)
				.catch((error: unknown) => {
					if (error instanceof GoogleError && error.status === 404) return null;
					throw error;
				});
			if (!type || type.deprecated) {
				throw new AdapterError(`There is no size ${offer} in ${zone}`);
			}
			const act = async (action: string, body?: unknown) =>
				api.wait(await api.call('POST', `zones/${zone}/instances/${name}/${action}`, body));
			const current = vm.machineType && last(vm.machineType);
			if (current === offer) {
				// an earlier change may have left it off
				if (vm.status === 'TERMINATED') await act('start');
				return;
			}
			// https://cloud.google.com/compute/docs/reference/rest/v1/instances/setMachineType
			const setType = (size: string) =>
				act('setMachineType', { machineType: `zones/${zone}/machineTypes/${size}` });
			await resizeStopped({
				name: vm.name,
				// https://cloud.google.com/compute/docs/reference/rest/v1/instances/stop
				stop: async () => {
					if (vm.status !== 'TERMINATED') await act('stop');
				},
				change: () => setType(offer),
				undo: async () => {
					if (current) await setType(current);
				},
				start: () => act('start'),
				retryMs: options.pollMs
			});
		},
		// a hard reset, which a VM that ran out of memory needs:
		// https://cloud.google.com/compute/docs/reference/rest/v1/instances/reset
		async restart(creds, id) {
			const api = client(creds);
			const vm = await owned(api, id);
			const { zone, name } = splitId(id);
			// reset only works on a running VM; a stopped one is started instead
			// https://cloud.google.com/compute/docs/reference/rest/v1/instances/start
			const action = vm.status === 'RUNNING' ? 'reset' : 'start';
			await api.wait(await api.call('POST', `zones/${zone}/instances/${name}/${action}`));
		}
	});
	return adapter;
}

export const gcp = gcpAdapter();
