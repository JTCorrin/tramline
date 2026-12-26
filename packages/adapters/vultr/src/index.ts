import {
	AdapterError,
	cappedHourly,
	cloudInit,
	defineAdapter,
	pollUntil,
	sanitizeMachineName,
	type MachinePort,
	type Offer,
	type ProviderNode,
	type Region,
	portSources
} from '@tramline/adapter-sdk';
import { z } from 'zod';
import { VultrClient, VultrError, type ClientOptions } from './client';

/**
 * Vultr: one instance per node, from Ubuntu 24.04, with cloud-init
 * `user_data`. Instances carry the `tramline` tag; the adapter only ever
 * lists and deletes tagged ones.
 *
 * A Vultr instance belongs to one firewall group at most, so there are two
 * shared ones: `tramline-mesh` lets in UDP 51820 and nothing else, and
 * `tramline-edge` lets in the same plus TCP 80 and 443. Every instance starts
 * in the mesh group, and `setEdge` moves it between the two. An instance with
 * public ports is in a third, its own (`tramline-ports-<instance ID>`), with
 * the rules of the shared one it left and those for its ports; it goes when
 * they close. Firewall groups have no labels, so a group counts as Tramline's
 * when it has its name and a rule whose notes say `tramline`.
 *
 * The address isn't known before the instance exists (reserving one first
 * costs extra and lingers in the account's quota), so cloud-init reads it
 * from Vultr's metadata service. See docs/adapters/vultr.md.
 */

export const TAG = 'tramline';
export const MESH_PORT = 51820;
export const MESH_GROUP = 'tramline-mesh';
export const EDGE_GROUP = 'tramline-edge';
/** The firewall group of an instance with public ports. */
export const portsGroup = (id: string) => `tramline-ports-${id}`;
/** Rules a firewall group holds: https://docs.vultr.com/product-overviews/firewall-groups */
export const MAX_RULES = 50;
/** The ports an edge node serves public domains on. */
export const EDGE_PORTS = ['80', '443'];
/** How a rule in Tramline's firewall groups starts its notes. */
export const RULE_NOTE = 'tramline';
/** The instance's public IPv4, from Vultr's metadata service (interface 0 is the public one). */
export const METADATA_ADDRESS =
	'curl -fsS --max-time 5 http://169.254.169.254/v1/interfaces/0/ipv4/address';
/**
 * Vultr's published overage rate for traffic out past what's included
 * (pooled across the account's instances): $0.01/GB, per
 * https://docs.vultr.com/support/platform/billing/what-is-the-bandwidth-overage-rate
 */
export const EGRESS_PER_GB = 0.01;

const credentials = z.object({
	apiKey: z.string().trim().min(1).regex(/^\S+$/, 'API key cannot contain whitespace').meta({
		title: 'API key',
		description: 'From Account → API in the Vultr customer portal. Tramline keeps it encrypted.',
		secret: true
	})
});

export type VultrCredentials = z.infer<typeof credentials>;

/** Up to 16 vCPUs, like the other clouds' general-purpose sizes. */
const MAX_VCPUS = 16;

/**
 * Cloud Compute (shared, high frequency, high performance) and Optimized
 * Cloud Compute. Left out: Cloud GPU (`vcg`, `vdm`) and the block-storage
 * VX1 sizes, which boot from a separate volume.
 */
const PLAN_TYPES = new Set(['vc2', 'vhf', 'vhp', 'voc']);

interface Price {
	monthly_cost?: number | null;
	hourly_cost?: number | null;
}

interface Plan extends Price {
	id: string;
	type: string;
	vcpu_count: number;
	/** MB */
	ram: number;
	/** GB */
	disk: number;
	/** GB of traffic out included a month */
	bandwidth: number;
	locations: string[];
	/** Prices that differ in some regions (São Paulo, say), by region ID. */
	location_cost?: Record<string, Price>;
	deploy_ondemand?: boolean;
	gpu_count?: number;
	gpu_brand?: string;
}

interface Instance {
	id: string;
	label: string;
	hostname?: string;
	region?: string;
	plan?: string;
	main_ip?: string;
	status?: string;
	power_status?: string;
	server_status?: string;
	tags?: string[];
	firewall_group_id?: string;
}

interface Group {
	id: string;
	description: string;
}

interface Rule {
	id?: number | string;
	ip_type: string;
	protocol: string;
	subnet: string;
	subnet_size: number;
	port?: string;
	notes?: string;
}

const anywhere = (protocol: string, port: string, notes: string): Rule => ({
	ip_type: 'v4',
	protocol,
	subnet: '0.0.0.0',
	subnet_size: 0,
	port,
	notes: `${RULE_NOTE}: ${notes}`
});

const MESH_RULES: Rule[] = [anywhere('udp', String(MESH_PORT), 'nodes reach each other’s mesh')];

// an instance has one group, so the edge group lets the mesh in too
const EDGE_RULES: Rule[] = [
	...MESH_RULES,
	...EDGE_PORTS.map((port) => anywhere('tcp', port, 'edge nodes serve public domains'))
];

const sameRule = (a: Rule, b: Rule) =>
	a.ip_type === b.ip_type &&
	a.protocol === b.protocol &&
	(a.port ?? '') === (b.port ?? '') &&
	a.subnet === b.subnet &&
	Number(a.subnet_size) === Number(b.subnet_size);

/** 80 and 443 are never public ports, so a rule for one is an edge node's. */
const isEdgeRule = (rule: Rule) => rule.protocol === 'tcp' && EDGE_PORTS.includes(rule.port ?? '');

/** Tramline's groups are told by a rule's notes, as groups have no labels. */
const marked = (rules: Rule[]) => rules.some((r) => r.notes?.startsWith(RULE_NOTE));

/**
 * The rules that open public ports: a rule takes one port and one subnet.
 * https://docs.vultr.com/reference/terraform/resources/firewall_rule
 */
const portRules = (ports: MachinePort[]): Rule[] =>
	portSources(ports).flatMap(({ port, sources }) =>
		sources.map((network) => {
			const [subnet, size] = network.split('/');
			return {
				ip_type: 'v4',
				protocol: 'tcp',
				subnet: subnet!,
				subnet_size: Number(size),
				port: String(port),
				notes: `${RULE_NOTE}: a service’s public port ${port}`
			};
		})
	);

const tagged = (instance: Instance) => instance.tags?.includes(TAG) ?? false;

/** Hostnames and labels: lowercase letters, digits and hyphens, starting with a letter, at most 63. */
export function instanceName(node: string) {
	return sanitizeMachineName(node, { maxLength: 63, fallback: 'tl', requireLetterStart: true });
}

/**
 * Sizes with a public IPv4 address. The cheapest plans (`…-v6`) are
 * IPv6-only, and the mesh and edge nodes need IPv4; the free-tier plan
 * (`…-free`, one per approved account) is left out too.
 */
export function usable(plan: Plan) {
	return (
		PLAN_TYPES.has(plan.type) &&
		!plan.id.endsWith('-v6') &&
		!plan.id.endsWith('-free') &&
		plan.deploy_ondemand !== false &&
		!(plan.gpu_count && plan.gpu_count > 0) &&
		(plan.gpu_brand ?? 'none') === 'none' &&
		plan.vcpu_count <= MAX_VCPUS
	);
}

/** US dollars an hour in a region: billed hourly up to the monthly price. */
function hourlyIn(plan: Plan, region: string) {
	const price = { ...plan, ...plan.location_cost?.[region] };
	const number = (value: number | null | undefined) =>
		typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
	const hourly = cappedHourly(number(price.hourly_cost), number(price.monthly_cost));
	return hourly === null ? null : Math.round(hourly * 1e6) / 1e6;
}

/**
 * Cloud-init that also locks root's password before enrolling. Vultr gives
 * every instance one, and there's no way to ask it not to; Tramline never
 * keeps it, and nothing can use it once it's locked.
 */
export function userData(install: { url: string; token: string }) {
	const config = cloudInit({ ...install, publicAddress: METADATA_ADDRESS });
	const locked = config.replace('\nruncmd:\n', '\nruncmd:\n  - [passwd, --lock, root]\n');
	if (locked === config) throw new Error('vultr: the cloud-init has no runcmd to extend');
	return locked;
}

function status(instance: Instance): ProviderNode['status'] {
	if (instance.status === 'pending' || instance.status === 'resizing') return 'provisioning';
	if (instance.status === 'suspended' || instance.status === 'closed') return 'stopped';
	if (instance.status !== 'active') return 'unknown';
	if (instance.power_status === 'stopped') return 'stopped';
	if (instance.server_status === 'ok' && instance.power_status === 'running') return 'running';
	return 'provisioning';
}

/** Vultr says 0.0.0.0 until the instance has its address. */
function address(instance: Instance) {
	const ip = instance.main_ip ?? '';
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip !== '0.0.0.0' ? ip : null;
}

const toNode = (instance: Instance): ProviderNode => ({
	id: instance.id,
	name: instance.label || instance.hostname || instance.id,
	region: instance.region ?? null,
	status: status(instance),
	address: address(instance),
	instructions: null
});

/** Instance IDs are UUIDs; anything else never reaches a URL. */
function instanceId(id: string) {
	if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new AdapterError(`${id} isn't a Vultr instance ID`);
	return id;
}

const notOurs = (name: string) =>
	new AdapterError(`${name} wasn't created by Tramline, so it was left alone`);

export function vultrAdapter(options: ClientOptions = {}) {
	const client = (creds: VultrCredentials) => new VultrClient(creds.apiKey, options);
	const query = (value: string) => encodeURIComponent(value);
	/** Firewall groups being made, so creates at the same time share one (Vultr allows duplicates). */
	const making = new Map<string, Promise<string>>();

	async function find(api: VultrClient, id: string) {
		try {
			return (await api.get<{ instance: Instance }>(`instances/${instanceId(id)}`)).instance;
		} catch (error) {
			if (error instanceof VultrError && error.status === 404) return null;
			throw error;
		}
	}

	const rulesOf = (api: VultrClient, group: string) =>
		api.list<Rule>(`firewalls/${query(group)}/rules`, 'firewall_rules');

	/** Tramline's group with this name, with its rules; `taken` when only someone else's has it. */
	async function findGroup(api: VultrClient, name: string) {
		const named = (await api.list<Group>('firewalls', 'firewall_groups')).filter(
			(g) => g.description === name
		);
		for (const group of named) {
			const rules = await rulesOf(api, group.id);
			if (marked(rules)) return { group, rules, taken: false };
		}
		return { group: null, rules: [], taken: named.length > 0 };
	}

	const taken = (name: string) =>
		new AdapterError(
			`The firewall group ${name} wasn't created by Tramline, so it was left alone. Rename or delete it, then try again.`
		);

	/** Tramline's group with at least these rules; returns its ID. */
	async function makeGroup(api: VultrClient, name: string, rules: Rule[]) {
		const found = await findGroup(api, name);
		if (found.taken) throw taken(name);
		if (found.group) {
			// rules someone else added stay
			for (const rule of rules.filter((r) => !found.rules.some((f) => sameRule(f, r)))) {
				await api.call('POST', `firewalls/${query(found.group.id)}/rules`, rule);
			}
			return found.group.id;
		}
		return newGroup(api, name, rules);
	}

	/** A new group with these rules, or none at all; returns its ID. */
	async function newGroup(api: VultrClient, name: string, rules: Rule[]) {
		const { firewall_group } = await api.call<{ firewall_group: Group }>('POST', 'firewalls', {
			description: name
		});
		try {
			// Tramline finds its groups by name, so one Vultr changed would be lost to it
			if (firewall_group.description !== undefined && firewall_group.description !== name) {
				throw new AdapterError(
					`Vultr shortened the name of the firewall group ${name}, so Tramline couldn't find it again. Nothing was changed; open these ports in Vultr's firewall yourself.`
				);
			}
			for (const rule of rules) {
				await api.call('POST', `firewalls/${query(firewall_group.id)}/rules`, rule);
			}
		} catch (error) {
			// a group without Tramline's rules would look like someone else's
			await api.call('DELETE', `firewalls/${query(firewall_group.id)}`).catch(() => {});
			throw error;
		}
		return firewall_group.id;
	}

	function ensureGroup(api: VultrClient, creds: VultrCredentials, name: string, rules: Rule[]) {
		const key = `${creds.apiKey}\0${name}`;
		const pending = making.get(key);
		if (pending) return pending;
		const made = makeGroup(api, name, rules).finally(() => making.delete(key));
		making.set(key, made);
		return made;
	}

	/** The group an instance is in, and those Tramline made for its public ports. */
	async function groupsOf(api: VultrClient, instance: Pick<Instance, 'id' | 'firewall_group_id'>) {
		const name = portsGroup(instance.id);
		const found: (Group & { rules: Rule[] })[] = [];
		for (const group of await api.list<Group>('firewalls', 'firewall_groups')) {
			if (group.description === name || group.id === instance.firewall_group_id) {
				found.push({ ...group, rules: await rulesOf(api, group.id) });
			}
		}
		const named = found.filter((g) => g.description === name);
		// one with this name and no rules is a create that got no further
		const own = named.filter((g) => !g.rules.length || marked(g.rules));
		const current = found.find((g) => g.id === instance.firewall_group_id) ?? null;
		return {
			current,
			/** `current`, when it's the instance's own. */
			mine: own.find((g) => g === current) ?? null,
			/** Its own, but not in use: left by a try that failed. */
			left: own.filter((g) => g !== current),
			taken: own.length < named.length
		};
	}

	/**
	 * Makes these a group's only rules, adding before removing, so what stays
	 * open never closes. A rule that can't be added takes the new ones with it.
	 */
	async function setRules(api: VultrClient, group: Group & { rules: Rule[] }, rules: Rule[]) {
		const path = `firewalls/${query(group.id)}/rules`;
		const remove = async (rule: Rule) => {
			try {
				await api.call('DELETE', `${path}/${query(String(rule.id))}`);
			} catch (error) {
				if (!(error instanceof VultrError && error.status === 404)) throw error;
			}
		};
		const added: Rule[] = [];
		try {
			for (const rule of rules.filter((r) => !group.rules.some((g) => sameRule(g, r)))) {
				const made = await api.call<{ firewall_rule: Rule }>('POST', path, rule);
				added.unshift(made.firewall_rule);
			}
		} catch (error) {
			for (const rule of added) await remove(rule).catch(() => {});
			throw error;
		}
		// the last first, in case Vultr numbers the rest again
		const extra = group.rules.filter((g) => !rules.some((r) => sameRule(g, r)));
		for (const rule of extra.sort((a, b) => Number(b.id) - Number(a.id))) await remove(rule);
	}

	/**
	 * Moves an instance to another group in one call, so it's never without
	 * one, and waits until it's there: Vultr only says it accepted the change.
	 * https://docs.vultr.com/products/compute/instances/cloud-compute/networking/enable-firewall
	 */
	async function moveTo(api: VultrClient, instance: Instance, group: string) {
		await api.call('PATCH', `instances/${query(instance.id)}`, { firewall_group_id: group });
		await pollUntil(
			async () => {
				const now = await find(api, instance.id);
				return !now || now.firewall_group_id === group ? true : null;
			},
			{
				pollMs: options.pollMs ?? 3_000,
				timeoutMs: options.changeTimeoutMs ?? 2 * 60_000,
				timeoutMessage: `Vultr hasn't moved ${instance.label || instance.id} to its new firewall group yet. Try again in a few minutes.`
			}
		);
	}

	/**
	 * Deletes an instance's own group, once the instance has left it or is
	 * gone: Vultr deletes one that's in use too, which leaves what's in it
	 * open. So one that someone put another instance in stays.
	 * https://docs.vultr.com/products/network/firewall-groups/management/delete
	 */
	async function deleteOwn(api: VultrClient, id: string, group: Group) {
		const all = await api.list<Instance>('instances', 'instances');
		if (all.some((i) => i.firewall_group_id === group.id && i.id !== id)) return;
		try {
			await api.call('DELETE', `firewalls/${query(group.id)}`);
		} catch (error) {
			if (!(error instanceof VultrError && error.status === 404)) throw error;
		}
	}

	async function ubuntu(api: VultrClient) {
		const all = await api.list<{ id: number; name: string; arch: string; family: string }>(
			'os',
			'os'
		);
		const found = all.find(
			(os) => os.family === 'ubuntu' && os.arch === 'x64' && /^Ubuntu 24\.04\b/.test(os.name)
		);
		if (!found) throw new AdapterError('Vultr no longer offers Ubuntu 24.04 x64');
		return found.id;
	}

	/** Waits for the instance's address; null when it takes too long, which isn't fatal. */
	async function addressOf(api: VultrClient, id: string) {
		const deadline = Date.now() + (options.addressTimeoutMs ?? 2 * 60_000);
		for (;;) {
			const instance = await find(api, id);
			if (!instance) throw new AdapterError(`Vultr deleted the new instance ${id}`);
			const ip = address(instance);
			if (ip || Date.now() > deadline) return ip;
			await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 3_000));
		}
	}

	const adapter = defineAdapter({
		meta: {
			id: 'vultr',
			name: 'Vultr',
			icon: 'cloud',
			description: 'Vultr cloud compute instances in your account'
		},
		credentials,
		capabilities: {
			spot: false,
			arch: ['amd64'],
			autoProvision: true,
			gpus: false,
			inventory: true,
			edgePorts: true,
			publicPorts: true,
			// a Vultr disk comes with the plan; only a bigger plan grows it
			diskResize: false,
			restart: true,
			// Vultr only upgrades, and a bigger plan's disk is the instance's from then on
			resize: { shrink: false, growsDisk: true, addressMayChange: false }
		},

		async validate(creds) {
			// a cheap read the key must be allowed, and that finds a clash early
			const found = await findGroup(client(creds), MESH_GROUP);
			if (found.taken) {
				throw new AdapterError(
					`The account already has a firewall group called ${MESH_GROUP} that Tramline didn't create. Rename or delete it, then try again.`
				);
			}
		},

		async listRegions(creds): Promise<Region[]> {
			const regions = await client(creds).list<{ id: string; city?: string }>('regions', 'regions');
			return regions
				.map((r) => ({ id: r.id, name: r.city ? `${r.id} (${r.city})` : r.id }))
				.sort((a, b) => a.id.localeCompare(b.id));
		},

		async listOffers(creds, region): Promise<Offer[]> {
			const api = client(creds);
			const regions = await api.list<{ id: string }>('regions', 'regions');
			if (!regions.some((r) => r.id === region)) {
				throw new AdapterError(`There is no region called ${region}`);
			}
			const plans = await api.list<Plan>('plans?type=all', 'plans');
			return plans
				.filter((p) => p.locations?.includes(region) && usable(p))
				.map((p) => ({ plan: p, hourly: hourlyIn(p, region) }))
				.sort(
					(a, b) =>
						a.plan.vcpu_count - b.plan.vcpu_count ||
						a.plan.ram - b.plan.ram ||
						(a.hourly ?? Infinity) - (b.hourly ?? Infinity) ||
						a.plan.id.localeCompare(b.plan.id)
				)
				.map(({ plan, hourly }) => ({
					id: plan.id,
					region,
					name: plan.id,
					vcpus: plan.vcpu_count,
					memoryMb: plan.ram,
					diskGb: plan.disk > 0 ? plan.disk : null,
					arch: 'amd64' as const,
					gpu: null,
					hourly,
					spotHourly: null,
					egressPerGb: EGRESS_PER_GB,
					includedEgressGb: plan.bandwidth >= 0 ? plan.bandwidth : null
				}));
		},

		async createNode(creds, spec) {
			const api = client(creds);
			const name = instanceName(spec.name);

			const same = await api.list<Instance>(
				`instances?tag=${TAG}&label=${query(name)}`,
				'instances'
			);
			if (same.some((i) => tagged(i) && i.label === name)) {
				throw new AdapterError(`The account already has an instance called ${name}`);
			}
			const plan = (await api.list<Plan>('plans?type=all', 'plans')).find(
				(p) => p.id === spec.offer
			);
			if (!plan) throw new AdapterError(`Vultr has no size called ${spec.offer}`);
			if (!usable(plan)) {
				throw new AdapterError(
					`${spec.offer} can't be used for a node: nodes need a public IPv4 address and no GPU`
				);
			}
			if (!plan.locations.includes(spec.region)) {
				throw new AdapterError(`${spec.offer} isn't sold in ${spec.region}`);
			}
			const osId = await ubuntu(api);
			const firewall = await ensureGroup(api, creds, MESH_GROUP, MESH_RULES);

			let instance: Instance | null = null;
			try {
				const created = await api.call<{ instance: Instance }>('POST', 'instances', {
					region: spec.region,
					plan: spec.offer,
					os_id: osId,
					label: name,
					hostname: name,
					tags: [TAG],
					user_data: Buffer.from(
						userData({ url: spec.install.url, token: spec.install.token })
					).toString('base64'),
					firewall_group_id: firewall,
					// the mesh and edge use IPv4
					enable_ipv6: false,
					backups: 'disabled',
					// the email would carry the root password
					activation_email: false
				});
				instance = created.instance;
				const ip = address(instance) ?? (await addressOf(api, instance.id));
				return {
					id: instance.id,
					name,
					region: spec.region,
					status: 'provisioning' as const,
					address: ip,
					instructions: null
				};
			} catch (error) {
				// nothing half-made is left behind, or billed; one that won't go is
				// still tagged, so it shows up among the account's leftover machines
				if (instance) await api.call('DELETE', `instances/${query(instance.id)}`).catch(() => {});
				throw error;
			}
		},

		async getNode(creds, id) {
			const instance = await find(client(creds), id);
			return instance && tagged(instance) ? toNode(instance) : null;
		},

		async listNodes(creds) {
			const instances = await client(creds).list<Instance>(`instances?tag=${TAG}`, 'instances');
			return instances
				.filter(tagged)
				.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
				.map(toNode);
		},

		async destroyNode(creds, id) {
			const api = client(creds);
			const instance = await find(api, id);
			if (instance) {
				if (!tagged(instance)) throw notOurs(instance.label || instance.id);
				try {
					await api.call('DELETE', `instances/${query(instance.id)}`);
				} catch (error) {
					if (!(error instanceof VultrError && error.status === 404)) throw error;
				}
			}
			// looked for even when the instance is gone, in case an earlier try got no further
			const { left } = await groupsOf(api, { id });
			if (!left.length) return;
			if (instance) {
				await pollUntil(async () => ((await find(api, id)) ? null : true), {
					pollMs: options.pollMs ?? 3_000,
					timeoutMs: options.changeTimeoutMs ?? 2 * 60_000,
					timeoutMessage: `Vultr is still deleting ${instance.label || instance.id}, so its firewall group ${portsGroup(id)} is still there. Try again in a few minutes.`
				});
			}
			for (const group of left) await deleteOwn(api, id, group);
		},

		// a stopped instance is started rather than rebooted
		// https://www.vultr.com/api/#tag/instances/operation/reboot-instance
		// https://www.vultr.com/api/#tag/instances/operation/start-instance
		async restart(creds, id) {
			const api = client(creds);
			const instance = await find(api, id);
			if (!instance) throw new AdapterError(`There is no instance ${id}`);
			if (!tagged(instance)) throw notOurs(instance.label || instance.id);
			const action = instance.power_status === 'stopped' ? 'start' : 'reboot';
			await api.call('POST', `instances/${query(instance.id)}/${action}`);
		},

		// a plan upgrade, which Vultr applies with a restart (unverified: that
		// it restarts the instance by itself)
		// https://www.vultr.com/api/#tag/instances/operation/update-instance
		async resize(creds, id, offer) {
			const api = client(creds);
			const instance = await find(api, id);
			if (!instance) throw new AdapterError(`There is no instance ${id}`);
			if (!tagged(instance)) throw notOurs(instance.label || instance.id);
			if (instance.plan === offer) return;
			// the plans this instance can move to, which are only bigger ones
			// https://www.vultr.com/api/#tag/instances/operation/get-instance-upgrades
			const { upgrades } = await api.get<{ upgrades: { plans?: string[] } }>(
				`instances/${query(instance.id)}/upgrades?type=plans`
			);
			if (!upgrades.plans?.includes(offer)) {
				throw new AdapterError(
					`${instance.label || instance.id} can't move to ${offer}: Vultr only upgrades to a bigger plan sold in its region`
				);
			}
			await api.call('PATCH', `instances/${query(instance.id)}`, { plan: offer });
		},

		async setEdge(creds, id, open) {
			const api = client(creds);
			const instance = await find(api, id);
			if (!instance) {
				// a machine that's gone has nothing open
				if (open) throw new AdapterError(`There is no instance ${id}`);
				return;
			}
			if (!tagged(instance)) throw notOurs(instance.label || instance.id);
			const { mine } = await groupsOf(api, instance);
			if (mine) {
				// in place: its public ports stay as they are
				const ports = mine.rules.filter((rule) => !isEdgeRule(rule));
				await setRules(api, mine, [...(open ? EDGE_RULES : MESH_RULES), ...ports]);
				return;
			}
			let target: string;
			if (open) {
				target = await ensureGroup(api, creds, EDGE_GROUP, EDGE_RULES);
				if (instance.firewall_group_id === target) return;
			} else {
				const edge = await findGroup(api, EDGE_GROUP);
				if (!edge.group || instance.firewall_group_id !== edge.group.id) return;
				target = await ensureGroup(api, creds, MESH_GROUP, MESH_RULES);
			}
			await api.call('PATCH', `instances/${query(instance.id)}`, { firewall_group_id: target });
		},

		async setPorts(creds, id, ports) {
			const api = client(creds);
			const instance = await find(api, id);
			if (!instance) {
				if (ports.length) throw new AdapterError(`There is no instance ${id}`);
				return;
			}
			const label = instance.label || instance.id;
			if (!tagged(instance)) throw notOurs(label);
			const open = portRules(ports);
			// room for the edge rules is kept, so the node can become an edge node later
			const needed = EDGE_RULES.length + open.length;
			if (needed > MAX_RULES) {
				throw new AdapterError(
					`These public ports need ${needed} rules, one for each port and address, and a Vultr firewall group holds ${MAX_RULES}. Open fewer ports on ${label}, or to fewer addresses, or move a service to another machine.`
				);
			}
			const { current, mine, left, taken: nameTaken } = await groupsOf(api, instance);
			const shared = [MESH_GROUP, EDGE_GROUP].includes(current?.description ?? '');
			if (current && !mine && !(shared && marked(current.rules))) {
				throw new AdapterError(
					`${label} is in the firewall group ${current.description || current.id}, which Tramline didn't add, so it was left alone`
				);
			}
			// with only one of the two, a change of the edge ports didn't finish
			const edge = mine
				? EDGE_PORTS.every((port) => mine.rules.some((r) => isEdgeRule(r) && r.port === port))
				: current?.description === EDGE_GROUP;
			const base = edge ? EDGE_RULES : MESH_RULES;
			for (const group of left) await deleteOwn(api, id, group);

			if (!open.length) {
				if (current && !mine) return;
				const target = await ensureGroup(api, creds, edge ? EDGE_GROUP : MESH_GROUP, base);
				await moveTo(api, instance, target);
				if (mine) await deleteOwn(api, id, mine);
				return;
			}

			const rules = [...base, ...open];
			if (mine) {
				const added = rules.filter((r) => !mine.rules.some((m) => sameRule(m, r)));
				if (mine.rules.length + added.length <= MAX_RULES) {
					await setRules(api, mine, rules);
					return;
				}
				// no room for the old and new rules together: it moves to a new group instead
			} else if (nameTaken) {
				throw taken(portsGroup(id));
			}
			// complete before the instance moves into it: Vultr lets everything
			// through a group without rules
			// https://docs.vultr.com/products/network/firewall-groups/faq
			await moveTo(api, instance, await newGroup(api, portsGroup(id), rules));
			if (mine) await deleteOwn(api, id, mine);
		}
	});
	return adapter;
}

export const vultr = vultrAdapter();
