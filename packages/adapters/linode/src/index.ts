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
import { throwawaySshKey } from '@tramline/adapter-sdk/ssh';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { LinodeClient, LinodeError, type ClientOptions } from './client';
import { linodeStorage } from './storage';

/**
 * Linode (Akamai Cloud): one Linode per node, from Ubuntu 24.04, with
 * cloud-init user data through Linode's Metadata service, so only regions
 * that have it are offered.
 *
 * Linodes carry the tag `tramline`; the adapter only ever lists and deletes
 * tagged ones. A Linode can be in only one Cloud Firewall at a time, so
 * there are two shared ones, both made by Tramline and tagged:
 * `tramline-mesh` lets in UDP 51820 and nothing else, and every Linode starts
 * in it; `tramline-edge` lets in the same plus TCP 80 and 443, and `setEdge`
 * swaps an edge node into it, and back, in one call. A Linode with public
 * ports is in a third, its own (`tramline-ports-<Linode ID>`), with the rules
 * of the shared one it left and one for each port; it goes when they close.
 * See docs/adapters/linode.md.
 */

export const TAG = 'tramline';
export const MESH_PORT = 51820;
export const MESH_FIREWALL = 'tramline-mesh';
export const EDGE_FIREWALL = 'tramline-edge';
/** The firewall of a Linode with public ports; at most 31 of the 32 characters Linode allows. */
export const portsFirewall = (id: number | string) => `tramline-ports-${id}`;
/**
 * Rules in a firewall, inbound and outbound together, and addresses in a rule:
 * https://techdocs.akamai.com/linode-api/reference/put-firewall-rules
 */
export const MAX_RULES = 25;
export const MAX_ADDRESSES = 255;
export const SSH_KEY = 'tramline-no-login';
export const IMAGE = 'linode/ubuntu24.04';
/** What a region needs: Linodes, cloud-init's user data, and Cloud Firewalls. */
export const REGION_NEEDS = ['Linodes', 'Metadata', 'Cloud Firewall'];

/**
 * Prints the address the machine reaches the internet from, when it's a
 * public one: a Linode's public IPv4 is on its own interface, so no
 * metadata lookup is needed.
 */
export const LOCAL_PUBLIC_ADDRESS =
	"ip -4 -o route get 1.1.1.1 | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | grep -Ev '^(10|127|0)\\.|^169\\.254\\.|^192\\.168\\.|^172\\.(1[6-9]|2[0-9]|3[01])\\.|^100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.'";

const ANYWHERE = { ipv4: ['0.0.0.0/0'], ipv6: ['::/0'] };

const credentials = z.object({
	token: z
		.string()
		.trim()
		.min(1)
		.regex(/^\S+$/, 'A personal access token cannot contain whitespace')
		.meta({
			title: 'Personal access token',
			description:
				'From My Profile → API Tokens, with Read/Write for Linodes and Firewalls (and Object Storage, for buckets). Tramline keeps it encrypted.',
			secret: true
		})
});

export type LinodeCredentials = z.infer<typeof credentials>;

/** Up to 16 vCPUs, like the other clouds' general-purpose sizes. */
const MAX_VCPUS = 16;

interface Price {
	hourly: number | null;
	monthly: number | null;
}

interface LinodeType {
	id: string;
	label: string;
	class: string;
	vcpus: number;
	/** MB */
	memory: number;
	/** MB */
	disk: number;
	/** GB of traffic out included a month, pooled across the account */
	transfer: number;
	gpus?: number;
	accelerated_devices?: number;
	price: Price;
	region_prices?: ({ id: string } & Price)[];
}

interface LinodeRegion {
	id: string;
	label: string;
	status: string;
	capabilities: string[];
	site_type?: string;
}

interface Linode {
	id: number;
	label: string;
	region: string;
	type: string;
	status: string;
	tags?: string[];
	ipv4?: string[];
}

interface Rule {
	action: 'ACCEPT' | 'DROP';
	protocol: string;
	ports?: string;
	addresses?: { ipv4?: string[]; ipv6?: string[] };
	label?: string;
	description?: string;
}

interface Rules {
	inbound_policy: 'ACCEPT' | 'DROP';
	outbound_policy: 'ACCEPT' | 'DROP';
	inbound?: Rule[];
	outbound?: Rule[];
}

interface Firewall {
	id: number;
	label: string;
	status: string;
	tags?: string[];
	rules?: Rules;
	/** What it's attached to. */
	entities?: { id: number; type: string }[];
}

const MESH_RULE: Rule = {
	action: 'ACCEPT',
	protocol: 'UDP',
	ports: String(MESH_PORT),
	addresses: ANYWHERE,
	label: 'tramline-mesh',
	description: 'Tramline: nodes reach each other’s WireGuard mesh'
};

const EDGE_RULE: Rule = {
	action: 'ACCEPT',
	protocol: 'TCP',
	ports: '80, 443',
	addresses: ANYWHERE,
	label: 'tramline-edge',
	description: 'Tramline: edge nodes serve public domains'
};

/** A Linode is in one firewall at a time, so the edge firewall keeps the mesh open too. */
const FIREWALLS: Record<string, Rule[]> = {
	[MESH_FIREWALL]: [MESH_RULE],
	[EDGE_FIREWALL]: [MESH_RULE, EDGE_RULE]
};

/** The rules that open public ports. Services listen on IPv4 only, so nothing opens on IPv6. */
function portRules(ports: MachinePort[]): Rule[] {
	return portSources(ports).flatMap(({ port, sources: from }) => {
		return Array.from({ length: Math.ceil(from.length / MAX_ADDRESSES) }, (_, i) => ({
			action: 'ACCEPT' as const,
			protocol: 'TCP',
			ports: String(port),
			addresses: { ipv4: from.slice(i * MAX_ADDRESSES, (i + 1) * MAX_ADDRESSES) },
			label: `tramline-port-${port}`,
			description: `Tramline: a service’s public port ${port}`
		}));
	});
}

const ours = (tags: string[] | undefined) => tags?.includes(TAG) ?? false;

/**
 * Linode labels: 3 to 64 letters, digits, hyphens, underscores and periods,
 * starting with a letter, ending with a letter or digit, and no two
 * separators in a row. They're unique on an account.
 */
export function linodeLabel(node: string) {
	const name = sanitizeMachineName(node, {
		maxLength: 64,
		fallback: 'tramline-node',
		requireLetterStart: true
	});
	return name.length < 3 ? `tl-${name}` : name;
}

/**
 * Cloud-init for a Linode: Tramline's, with password sign-in over SSH
 * turned off and the root password locked, so the password Linode requires
 * at create (random, never kept) can't be used, even on the Lish console.
 */
export function linodeUserData(install: { url: string; token: string }) {
	const base = cloudInit({ ...install, publicAddress: LOCAL_PUBLIC_ADDRESS });
	if (!base.startsWith('#cloud-config\n') || !base.includes('\nruncmd:\n')) {
		throw new Error('linodeUserData: unexpected cloud-init layout');
	}
	return base
		.replace('#cloud-config\n', '#cloud-config\nssh_pwauth: false\n')
		.replace('\nruncmd:\n', "\nruncmd:\n  - [sh, -c, 'passwd --lock root || true']\n");
}

/** A long random root password: Linode requires one. It's never stored or logged. */
const rootPassword = () => randomBytes(36).toString('base64url');

const PRIVATE_V4 =
	/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

/** The Linode's public IPv4 (its first; a private one may follow). */
export function publicIpv4(linode: Pick<Linode, 'ipv4'>) {
	return (
		linode.ipv4?.find((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && !PRIVATE_V4.test(ip)) ?? null
	);
}

function status(linode: Linode): ProviderNode['status'] {
	if (linode.status === 'running') return 'running';
	if (
		[
			'provisioning',
			'booting',
			'rebooting',
			'busy',
			'migrating',
			'rebuilding',
			'cloning',
			'restoring'
		].includes(linode.status)
	) {
		return 'provisioning';
	}
	if (['offline', 'stopped', 'shutting_down', 'deleting'].includes(linode.status)) {
		return 'stopped';
	}
	if (linode.status === 'billing_suspension') return 'error';
	return 'unknown';
}

const toNode = (linode: Linode): ProviderNode => ({
	id: String(linode.id),
	name: linode.label,
	region: linode.region ?? null,
	status: status(linode),
	address: publicIpv4(linode),
	instructions: null
});

/** Linode IDs are numbers; `createNode` returns them as strings. */
function linodeId(id: string) {
	if (!/^\d{1,16}$/.test(id)) throw new AdapterError(`${id} isn't a Linode ID`);
	return id;
}

const sameRule = (a: Rule, b: Rule) =>
	a.action === b.action &&
	a.protocol.toUpperCase() === b.protocol.toUpperCase() &&
	(a.ports ?? '').replace(/\s/g, '') === (b.ports ?? '').replace(/\s/g, '');

/** A rule with who it lets in, to tell whether a firewall already has it. */
const exactly = (rule: Rule) =>
	JSON.stringify([
		rule.action,
		rule.protocol.toUpperCase(),
		(rule.ports ?? '').replace(/\s/g, ''),
		[...(rule.addresses?.ipv4 ?? [])].sort(),
		[...(rule.addresses?.ipv6 ?? [])].sort()
	]);

const usable = (region: LinodeRegion) =>
	region.status === 'ok' &&
	region.site_type !== 'distributed' &&
	REGION_NEEDS.every((need) => region.capabilities.includes(need));

/** The price in a region: its override, when Linode has one there. */
const priceIn = (
	prices: Price,
	overrides: ({ id: string } & Price)[] | undefined,
	region: string
) => overrides?.find((p) => p.id === region) ?? prices;

const numberOrNull = (value: unknown) =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export function linodeAdapter(options: ClientOptions & { now?: () => Date } = {}) {
	const client = (creds: LinodeCredentials) => new LinodeClient(creds.token, options);
	const notFound = (error: unknown) => error instanceof LinodeError && error.status === 404;

	async function find(api: LinodeClient, id: string) {
		try {
			return await api.get<Linode>(`linode/instances/${linodeId(id)}`);
		} catch (error) {
			if (notFound(error)) return null;
			throw error;
		}
	}

	async function findOurs(api: LinodeClient, id: string) {
		const linode = await find(api, id);
		if (linode && !ours(linode.tags)) {
			throw new AdapterError(`${linode.label} wasn't created by Tramline, so it was left alone`);
		}
		return linode;
	}

	const findFirewall = async (api: LinodeClient, label: string) =>
		(await api.list<Firewall>('networking/firewalls', { label })).find((f) => f.label === label) ??
		null;

	function checkFirewall(found: Firewall) {
		if (!ours(found.tags)) {
			throw new AdapterError(
				`The Cloud Firewall ${found.label} wasn't created by Tramline, so it was left alone. Rename or delete it, then try again.`
			);
		}
		if (found.status !== 'enabled') {
			throw new AdapterError(
				`The Cloud Firewall ${found.label} is ${found.status}. Enable it in Cloud Manager, then try again.`
			);
		}
	}

	async function createFirewall(api: LinodeClient, label: string, inbound: Rule[]) {
		const created = await api.call<Firewall>('POST', 'networking/firewalls', {
			label,
			tags: [TAG],
			rules: { inbound_policy: 'DROP', outbound_policy: 'ACCEPT', inbound, outbound: [] }
		});
		return created.id;
	}

	/**
	 * Makes these a Linode's own firewall's only rules. One call replaces them
	 * all, so the ports that stay never close.
	 * https://techdocs.akamai.com/linode-api/reference/put-firewall-rules
	 */
	async function setRules(api: LinodeClient, firewall: Firewall, inbound: Rule[]) {
		checkFirewall(firewall);
		const now = firewall.rules;
		if (
			now?.inbound_policy === 'DROP' &&
			now.outbound_policy === 'ACCEPT' &&
			!now.outbound?.length &&
			now.inbound?.map(exactly).join() === inbound.map(exactly).join()
		) {
			return;
		}
		await api.call('PUT', `networking/firewalls/${firewall.id}/rules`, {
			inbound_policy: 'DROP',
			outbound_policy: 'ACCEPT',
			inbound,
			outbound: []
		});
	}

	/** The firewalls a Linode is in; throws when one isn't Tramline's. */
	async function firewallsOf(api: LinodeClient, linode: Linode) {
		const attached = await api.list<Firewall>(`linode/instances/${linode.id}/firewalls`);
		const known = new Set([MESH_FIREWALL, EDGE_FIREWALL, portsFirewall(linode.id)]);
		const foreign = attached.find((f) => !known.has(f.label) || !ours(f.tags));
		if (foreign) {
			throw new AdapterError(
				`${linode.label} is behind the firewall ${foreign.label}, which Tramline didn't add, so it was left alone`
			);
		}
		return { attached, own: attached.find((f) => f.label === portsFirewall(linode.id)) };
	}

	/** One call swaps a Linode's firewall, so it's never without one. */
	async function moveTo(api: LinodeClient, linode: Linode, attached: Firewall[], target: number) {
		if (attached.length === 1 && attached[0]!.id === target) return;
		await api.call('PUT', `linode/instances/${linode.id}/firewalls`, { firewall_ids: [target] });
	}

	/** The firewall Tramline made for one Linode's public ports, if it's there. */
	async function findOwn(api: LinodeClient, id: string) {
		const found = await findFirewall(api, portsFirewall(id));
		return found && ours(found.tags) ? found : null;
	}

	/**
	 * Deletes a Linode's own firewall, once the Linode has left it or is gone:
	 * Linode deletes one that's in use too, which leaves what's in it open. So
	 * one that someone put another machine in stays.
	 * https://techdocs.akamai.com/linode-api/reference/delete-firewall
	 */
	async function deleteOwn(api: LinodeClient, id: string, firewall: Firewall) {
		if (firewall.entities?.some((e) => e.type !== 'linode' || String(e.id) !== id)) return;
		try {
			await api.call('DELETE', `networking/firewalls/${firewall.id}`);
		} catch (error) {
			if (!notFound(error)) throw error;
		}
	}

	/** A firewall Tramline made, with at least its rules; returns its ID. */
	async function ensureFirewall(api: LinodeClient, label: string, retry = true): Promise<number> {
		const rules = FIREWALLS[label]!;
		const found = await findFirewall(api, label);
		if (found) {
			checkFirewall(found);
			const current = found.rules;
			const missing = rules.filter((rule) => !current?.inbound?.some((r) => sameRule(r, rule)));
			if (missing.length) {
				// rules someone else added stay
				await api.call('PUT', `networking/firewalls/${found.id}/rules`, {
					inbound_policy: current?.inbound_policy ?? 'DROP',
					outbound_policy: current?.outbound_policy ?? 'ACCEPT',
					inbound: [...(current?.inbound ?? []), ...missing],
					outbound: current?.outbound ?? []
				});
			}
			return found.id;
		}
		try {
			return await createFirewall(api, label, rules);
		} catch (error) {
			// another create made it first: labels are unique
			if (retry && error instanceof LinodeError && error.status === 400) {
				return ensureFirewall(api, label, false);
			}
			throw error;
		}
	}

	async function region(api: LinodeClient, id: string) {
		let found: LinodeRegion;
		try {
			found = await api.get<LinodeRegion>(`regions/${encodeURIComponent(id)}`);
		} catch (error) {
			if (notFound(error)) throw new AdapterError(`There is no Linode region called ${id}`);
			throw error;
		}
		if (!usable(found)) {
			throw new AdapterError(
				`Tramline can’t create Linodes in ${id}: it needs a region with ${REGION_NEEDS.join(', ')}, which is up`
			);
		}
		return found;
	}

	const destroy = async (api: LinodeClient, id: number) => {
		try {
			await api.call('DELETE', `linode/instances/${id}`);
		} catch (error) {
			if (!notFound(error)) throw error;
		}
	};

	const adapter = defineAdapter({
		meta: {
			id: 'linode',
			name: 'Linode',
			icon: 'cloud',
			description: 'Linodes (Akamai Cloud) on your account'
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
			restart: true,
			// the disks keep their size (allow_auto_disk_resize: false); a smaller
			// type needs them to fit. Unverified: that a resize in the same data
			// center keeps the Linode's IPs, as Akamai's guide says
			resize: { shrink: true, growsDisk: false, addressMayChange: false }
		},

		async validate(creds) {
			const api = client(creds);
			// cheap reads the token must be allowed, which also find a clash early
			await api.get('linode/instances?page=1&page_size=25');
			for (const label of [MESH_FIREWALL, EDGE_FIREWALL]) {
				const found = await findFirewall(api, label);
				if (found && !ours(found.tags)) {
					throw new AdapterError(
						`The account already has a Cloud Firewall called ${label} that Tramline didn't create. Rename or delete it, then try again.`
					);
				}
			}
		},

		async listRegions(creds): Promise<Region[]> {
			const regions = await client(creds).list<LinodeRegion>('regions');
			return regions
				.filter(usable)
				.map((r) => ({ id: r.id, name: `${r.id} (${r.label})` }))
				.sort((a, b) => a.id.localeCompare(b.id));
		},

		storage: linodeStorage<LinodeCredentials>({ client, fetch: options.fetch, now: options.now }),

		async listOffers(creds, regionId): Promise<Offer[]> {
			const api = client(creds);
			const [, types, availability, transfer] = await Promise.all([
				region(api, regionId),
				api.list<LinodeType>('linode/types'),
				api
					.get<{ plan: string; available: boolean }[]>(
						`regions/${encodeURIComponent(regionId)}/availability`
					)
					.catch(() => []),
				// the overage rate; a size is listed without one rather than a guess
				api
					.list<{ id: string; price: Price; region_prices?: ({ id: string } & Price)[] }>(
						'network-transfer/prices'
					)
					.then((prices) => prices.find((p) => p.id === 'network_transfer') ?? null)
					.catch(() => null)
			]);
			const soldOut = new Set(availability.filter((a) => !a.available).map((a) => a.plan));
			// Linode calls the per-GB rate `hourly`
			const egressPerGb = transfer
				? numberOrNull(priceIn(transfer.price, transfer.region_prices, regionId).hourly)
				: null;
			return types
				.filter(
					(t) =>
						t.vcpus <= MAX_VCPUS &&
						!t.gpus &&
						!t.accelerated_devices &&
						t.class !== 'gpu' &&
						t.class !== 'accelerated' &&
						!soldOut.has(t.id)
				)
				.sort((a, b) => a.vcpus - b.vcpus || a.memory - b.memory || a.id.localeCompare(b.id))
				.map((t) => {
					const price = priceIn(t.price, t.region_prices, regionId);
					const hourly = cappedHourly(numberOrNull(price.hourly), numberOrNull(price.monthly));
					return {
						id: t.id,
						region: regionId,
						name: t.label || t.id,
						vcpus: t.vcpus,
						memoryMb: t.memory,
						diskGb: t.disk > 0 ? Math.round(t.disk / 1024) : null,
						arch: 'amd64' as const,
						gpu: null,
						hourly: hourly === null ? null : Math.round(hourly * 1e6) / 1e6,
						spotHourly: null,
						egressPerGb,
						includedEgressGb: t.transfer > 0 ? t.transfer : null
					};
				});
		},

		async createNode(creds, spec) {
			const api = client(creds);
			const label = linodeLabel(spec.name);
			await region(api, spec.region);

			const same = await api.list<Linode>('linode/instances', { label });
			if (same.some((l) => l.label === label)) {
				throw new AdapterError(`The account already has a Linode called ${label}`);
			}
			const firewall = await ensureFirewall(api, MESH_FIREWALL);

			let linode: Linode;
			try {
				linode = await api.call<Linode>('POST', 'linode/instances', {
					label,
					region: spec.region,
					type: spec.offer,
					image: IMAGE,
					tags: [TAG],
					// required by Linode; locked by cloud-init, never kept
					root_pass: rootPassword(),
					authorized_keys: [throwawaySshKey({ type: 'ed25519', comment: SSH_KEY })],
					metadata: {
						user_data: Buffer.from(
							linodeUserData({ url: spec.install.url, token: spec.install.token })
						).toString('base64')
					},
					// a firewall on the Linode as a whole, which needs configuration-profile interfaces
					interface_generation: 'legacy_config',
					firewall_id: firewall,
					private_ip: false,
					booted: true
				});
			} catch (error) {
				if (error instanceof LinodeError && error.status < 500) {
					if (error.code === 'interface_generation') {
						throw new AdapterError(
							`${error.message}. Tramline needs configuration-profile interfaces: under Account → Settings, let new Linodes use them.`
						);
					}
					throw error;
				}
				// no answer, or a server error: the Linode may have been made anyway
				const made = await api
					.list<Linode>('linode/instances', { label })
					.catch(() => [] as Linode[]);
				for (const l of made) {
					if (l.label === label && ours(l.tags)) await destroy(api, l.id).catch(() => {});
				}
				throw error;
			}

			try {
				// never leave a Linode running outside the mesh firewall
				const attached = await api.list<{ id: number }>(`linode/instances/${linode.id}/firewalls`);
				if (!attached.some((f) => f.id === firewall)) {
					throw new AdapterError(
						`Linode didn't put ${label} behind the ${MESH_FIREWALL} firewall, so it was deleted`
					);
				}
				const address = publicIpv4(linode);
				if (!address) {
					throw new AdapterError(`Linode gave ${label} no public IPv4 address, so it was deleted`);
				}
				return {
					id: String(linode.id),
					name: label,
					region: spec.region,
					status: 'provisioning' as const,
					address,
					instructions: null
				};
			} catch (error) {
				// nothing half-made is left behind, or billed
				await destroy(api, linode.id).catch(() => {});
				throw error;
			}
		},

		async getNode(creds, id) {
			const linode = await find(client(creds), id);
			return linode && ours(linode.tags) ? toNode(linode) : null;
		},

		async listNodes(creds) {
			const linodes = await client(creds).list<Linode>('linode/instances', { tags: TAG });
			return linodes
				.filter((l) => ours(l.tags))
				.sort((a, b) => a.id - b.id)
				.map(toNode);
		},

		async destroyNode(creds, id) {
			const api = client(creds);
			const linode = await findOurs(api, id);
			if (linode) await destroy(api, linode.id);
			// looked for even when the Linode is gone, in case an earlier try got no further
			const own = await findOwn(api, id);
			if (!own) return;
			if (linode) {
				await pollUntil(async () => ((await find(api, id)) ? null : true), {
					pollMs: options.pollMs ?? 3_000,
					timeoutMs: options.goneTimeoutMs ?? 2 * 60_000,
					timeoutMessage: `Linode is still deleting ${linode.label}, so its firewall ${own.label} is still there. Try again in a few minutes.`
				});
			}
			await deleteOwn(api, id, own);
		},

		// a reboot shuts the Linode down, forcing it off when it won't go, and boots it;
		// one that's offline is booted instead
		// https://techdocs.akamai.com/linode-api/reference/post-reboot-linode-instance
		async restart(creds, id) {
			const api = client(creds);
			const linode = await findOurs(api, id);
			if (!linode) throw new AdapterError(`There is no Linode ${id}`);
			const action = linode.status === 'offline' ? 'boot' : 'reboot';
			await api.call('POST', `linode/instances/${linode.id}/${action}`, {});
		},

		// Linode resizes by migrating the machine to a host with room, which
		// powers it off and, unverified, boots it again once it was running
		// https://techdocs.akamai.com/linode-api/reference/post-resize-linode-instance
		async resize(creds, id, offer) {
			const api = client(creds);
			const linode = await findOurs(api, id);
			if (!linode) throw new AdapterError(`There is no Linode ${id}`);
			// checked before anything moves
			const type = (await api.list<LinodeType>('linode/types')).find((t) => t.id === offer);
			if (!type) throw new AdapterError(`There is no size ${offer} in ${linode.region}`);
			if (type.gpus || type.accelerated_devices || ['gpu', 'accelerated'].includes(type.class)) {
				throw new AdapterError(
					`${offer} needs an image of its own, so add a node of that size instead`
				);
			}
			if (linode.type === offer) return;
			const used = (await api.list<{ size: number }>(`linode/instances/${linode.id}/disks`)).reduce(
				(sum, disk) => sum + disk.size,
				0
			);
			if (used > type.disk) {
				throw new AdapterError(
					`${offer}'s ${Math.round(type.disk / 1024)} GB disk can't hold ${linode.label}'s ${Math.round(used / 1024)} GB`
				);
			}
			await api.call('POST', `linode/instances/${linode.id}/resize`, {
				type: offer,
				allow_auto_disk_resize: false,
				migration_type: 'cold'
			});
		},

		async setEdge(creds, id, open) {
			const api = client(creds);
			const linode = await findOurs(api, id);
			if (!linode) {
				// a machine that's gone has nothing open
				if (open) throw new AdapterError(`There is no Linode ${id}`);
				return;
			}
			const { attached, own } = await firewallsOf(api, linode);
			if (own) {
				// in place: its public ports stay as they are
				const ports = (own.rules?.inbound ?? []).filter(
					(rule) => !sameRule(rule, MESH_RULE) && !sameRule(rule, EDGE_RULE)
				);
				await setRules(api, own, [...FIREWALLS[open ? EDGE_FIREWALL : MESH_FIREWALL]!, ...ports]);
				return;
			}
			const target = await ensureFirewall(api, open ? EDGE_FIREWALL : MESH_FIREWALL);
			await moveTo(api, linode, attached, target);
		},

		async setPorts(creds, id, ports) {
			const api = client(creds);
			const linode = await findOurs(api, id);
			if (!linode) {
				if (ports.length) throw new AdapterError(`There is no Linode ${id}`);
				return;
			}
			const open = portRules(ports);
			// room for the edge rule is kept, so the node can become an edge node later
			const needed = FIREWALLS[EDGE_FIREWALL]!.length + open.length;
			if (needed > MAX_RULES) {
				throw new AdapterError(
					`These public ports need ${needed} rules, and a Cloud Firewall holds ${MAX_RULES}. Open fewer ports on ${linode.label}, or move a service to another machine.`
				);
			}
			const { attached, own } = await firewallsOf(api, linode);
			// 80 and 443 are never public ports, so their rule means an edge node
			const edge = own
				? own.rules?.inbound?.some((rule) => sameRule(rule, EDGE_RULE))
				: attached.some((f) => f.label === EDGE_FIREWALL);
			const shared = edge ? EDGE_FIREWALL : MESH_FIREWALL;

			if (!open.length) {
				if (own || !attached.length) {
					await moveTo(api, linode, attached, await ensureFirewall(api, shared));
				}
				const left = await findOwn(api, id);
				if (left) await deleteOwn(api, id, left);
				return;
			}

			// complete before the Linode moves into it
			const rules = [...FIREWALLS[shared]!, ...open];
			const found = own ?? (await findFirewall(api, portsFirewall(linode.id)));
			if (found) await setRules(api, found, rules);
			const target = found?.id ?? (await createFirewall(api, portsFirewall(linode.id), rules));
			await moveTo(api, linode, attached, target);
		}
	});
	return adapter;
}

export const linode = linodeAdapter();
