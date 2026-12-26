import {
	AdapterError,
	cappedHourly,
	cloudInit,
	defineAdapter,
	pollUntil,
	resizeStopped,
	sanitizeMachineName,
	type Offer,
	type ProviderNode,
	type Region,
	cidr,
	portSources,
	type PortSources
} from '@tramline/adapter-sdk';
import { throwawaySshKey as createThrowawaySshKey } from '@tramline/adapter-sdk/ssh';
import { z } from 'zod';
import { DigitalOceanClient, DigitalOceanError, type ClientOptions } from './client';
import { spacesStorage } from './storage';

/**
 * DigitalOcean: one Droplet per node, from Ubuntu 24.04, with cloud-init
 * `user_data`. Each Droplet keeps the public IPv4 it is given for as long as
 * it exists, and cloud-init reads it from the metadata service to offer it
 * as the node's mesh endpoint.
 *
 * Droplets carry the tag `tramline`; the adapter only ever lists and deletes
 * tagged ones. The cloud firewall `tramline-mesh` applies to that tag and
 * lets in UDP 51820 and nothing else. An edge node is also added, by ID, to
 * `tramline-edge`, which lets in TCP 80 and 443; DigitalOcean combines the
 * rules of every firewall on a Droplet. A Droplet whose services have public
 * ports gets a firewall of its own, `tramline-ports-<Droplet ID>`, for as long
 * as they do. See docs/adapters/digitalocean.md.
 */

export const TAG = 'tramline';
export const MESH_PORT = 51820;
export const MESH_FIREWALL = 'tramline-mesh';
export const EDGE_FIREWALL = 'tramline-edge';
/** Each Droplet's own firewall for its services' public ports, before its ID. */
export const PORTS_FIREWALL = 'tramline-ports';
/** The ports an edge node serves public domains on. */
export const EDGE_PORTS = ['80', '443'];
export const SSH_KEY = 'tramline-no-login';
export const DEFAULT_IMAGE = 'ubuntu-24-04-x64';
/** The Droplet's own public IPv4, from its metadata service. */
export const METADATA_ADDRESS =
	'curl -fsS --max-time 5 http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address';
const ANYWHERE = ['0.0.0.0/0', '::/0'];
/** https://docs.digitalocean.com/products/networking/firewalls/details/limits/ */
export const MAX_RULES = 50;
export const MAX_SOURCES_PER_RULE = 1000;

/**
 * DigitalOcean's overage rate for traffic out past the included transfer:
 * $0.01 per GiB. Its docs bill in GiB, a little more than a GB, so a dollar
 * a hundred GB slightly overstates it.
 */
export const EGRESS_PER_GB = 0.01;
/**
 * A size's `transfer` is in TB, and DigitalOcean's pricing shows a 1 TB plan
 * as "1,000 GiB": so 1,000 per TB. Counted as GB (a GiB is about 7% more),
 * which slightly understates what's included. DigitalOcean also pools
 * transfer across all of an account's Droplets, so per machine this is
 * conservative.
 */
export const GB_PER_TB = 1000;

const credentials = z.object({
	token: z.string().trim().min(1).regex(/^\S+$/, 'API token cannot contain whitespace').meta({
		title: 'API token',
		description:
			'A personal access token from API → Tokens, with Full Access or the scopes in the guide. Tramline keeps it encrypted.',
		secret: true
	}),
	image: z
		.string()
		.trim()
		.regex(/^[a-z0-9][a-z0-9.-]*$/, 'Use a public image’s slug, like ubuntu-24-04-x64')
		.default(DEFAULT_IMAGE)
		.meta({ description: 'A public x64 image with cloud-init, by slug.' }),
	spacesAccessKey: z
		.string()
		.trim()
		.regex(/^[A-Z0-9]{16,128}$/, 'Paste the Spaces access key ID')
		.optional()
		.meta({
			title: 'Spaces access key (for buckets)',
			description:
				'Optional: a Full Access key from Spaces Object Storage → Access Keys, for making buckets. Leave both blank if you don’t want buckets on DigitalOcean.'
		}),
	spacesSecretKey: z
		.string()
		.trim()
		.min(1)
		.optional()
		.meta({ title: 'Spaces secret key', secret: true })
});

export type DigitalOceanCredentials = z.infer<typeof credentials>;

/** Up to 16 vCPUs, like the other clouds' general-purpose sizes. */
const MAX_VCPUS = 16;

interface Size {
	slug: string;
	description?: string;
	vcpus: number;
	/** MB */
	memory: number;
	/** GB */
	disk: number;
	/** TB a month */
	transfer: number;
	price_monthly: number | null;
	price_hourly: number | null;
	regions: string[];
	available: boolean;
	gpu_info?: unknown;
}

interface DoRegion {
	slug: string;
	name: string;
	available: boolean;
	features?: string[];
	sizes?: string[];
}

interface Droplet {
	id: number;
	name: string;
	status: string;
	tags?: string[];
	region?: { slug: string };
	networks?: { v4?: { ip_address: string; type: string }[] };
	size_slug?: string;
	/** GB; it stays when the size changes without growing the disk. */
	disk?: number;
}

interface Target {
	addresses?: string[];
	droplet_ids?: number[];
	load_balancer_uids?: string[];
	kubernetes_ids?: string[];
	tags?: string[];
}

interface Rule {
	protocol: string;
	ports?: string;
	action?: string;
	sources?: Target;
	destinations?: Target;
}

interface Firewall {
	id: string;
	name: string;
	/** `waiting` while DigitalOcean puts changes on the Droplets, then `succeeded` or `failed`. */
	status?: string;
	droplet_ids?: number[] | null;
	tags?: string[] | null;
	inbound_rules?: Rule[] | null;
	outbound_rules?: Rule[] | null;
}

interface SshKey {
	id: number;
	name: string;
	public_key: string;
}

const MESH_IN: Rule[] = [
	{ protocol: 'udp', ports: String(MESH_PORT), sources: { addresses: ANYWHERE } }
];
/** All traffic out: the mesh, image pulls, Tramline itself. */
const ALL_OUT: Rule[] = [
	{ protocol: 'tcp', ports: '0', destinations: { addresses: ANYWHERE } },
	{ protocol: 'udp', ports: '0', destinations: { addresses: ANYWHERE } },
	{ protocol: 'icmp', destinations: { addresses: ANYWHERE } }
];
const EDGE_IN: Rule[] = EDGE_PORTS.map((ports) => ({
	protocol: 'tcp',
	ports,
	sources: { addresses: ANYWHERE }
}));

interface FirewallKind {
	name: string;
	inbound: Rule[];
	outbound: Rule[];
	/** The tags it applies to: the mesh to every node, the edge to none (Droplets are added by ID). */
	tags: string[];
}
const MESH: FirewallKind = {
	name: MESH_FIREWALL,
	inbound: MESH_IN,
	outbound: ALL_OUT,
	tags: [TAG]
};
const EDGE: FirewallKind = { name: EDGE_FIREWALL, inbound: EDGE_IN, outbound: [], tags: [] };

/** A rule as a string, so ones DigitalOcean wrote back compare equal to ones Tramline sent. */
function ruleKey(direction: string, rule: Rule) {
	const target = (direction === 'in' ? rule.sources : rule.destinations) ?? {};
	const ports =
		rule.protocol === 'icmp' || !rule.ports || ['all', '0', '1-65535'].includes(rule.ports)
			? 'all'
			: rule.ports;
	const others = [
		...(target.droplet_ids ?? []).map(String),
		...(target.load_balancer_uids ?? []),
		...(target.kubernetes_ids ?? []),
		...(target.tags ?? [])
	].sort();
	return [
		direction,
		rule.protocol,
		ports,
		rule.action ?? 'allow',
		[...(target.addresses ?? [])].sort().join(','),
		others.join(',')
	].join('|');
}

const rulesOf = (inbound: Rule[], outbound: Rule[]) =>
	[...inbound.map((r) => ruleKey('in', r)), ...outbound.map((r) => ruleKey('out', r))].sort();

/**
 * DigitalOcean firewalls have no labels, so one is Tramline's when it has
 * exactly the rules Tramline gives it (and, for the edge, applies to no tag,
 * so it can only open the Droplets Tramline adds). A firewall someone
 * changed is left alone.
 */
function isOurs(firewall: Firewall, kind: FirewallKind) {
	const same =
		JSON.stringify(rulesOf(firewall.inbound_rules ?? [], firewall.outbound_rules ?? [])) ===
		JSON.stringify(rulesOf(kind.inbound, kind.outbound));
	return same && (kind.tags.length > 0 || !(firewall.tags ?? []).length);
}

/** A firewall's rules for public ports; throws when DigitalOcean has no room for them. */
function portRules(ports: PortSources[]): Rule[] {
	if (ports.length > MAX_RULES) {
		throw new AdapterError(
			`DigitalOcean allows ${MAX_RULES} rules in a firewall, and this Droplet's public ports need ${ports.length}. Open fewer ports on it.`
		);
	}
	const crowded = ports.find((p) => p.sources.length > MAX_SOURCES_PER_RULE);
	if (crowded) {
		throw new AdapterError(
			`DigitalOcean allows ${MAX_SOURCES_PER_RULE} addresses in a firewall rule, and port ${crowded.port} lists ${crowded.sources.length}. Combine some into ranges.`
		);
	}
	return ports.map(({ port, sources }) => ({
		protocol: 'tcp',
		ports: String(port),
		sources: { addresses: sources }
	}));
}

/** The public ports a firewall opens, or null when it holds anything Tramline wouldn't put there. */
function publicPortsOf(firewall: Firewall): PortSources[] | null {
	if (firewall.outbound_rules?.length) return null;
	const ports: PortSources[] = [];
	for (const rule of firewall.inbound_rules ?? []) {
		const { addresses: listed, ...others } = rule.sources ?? {};
		const addresses = listed ?? [];
		const plain =
			rule.protocol === 'tcp' &&
			(rule.action ?? 'allow') === 'allow' &&
			/^[1-9]\d*$/.test(rule.ports ?? '') &&
			addresses.length > 0 &&
			addresses.every((a) => /^[\d./]+$/.test(a)) &&
			Object.values(others).every((list) => !list?.length);
		if (!plain) return null;
		ports.push({ port: Number(rule.ports), sources: addresses.map(cidr).sort() });
	}
	return ports.sort((a, b) => a.port - b.port);
}

/**
 * Whether a Droplet's ports firewall is Tramline's. There are no labels to
 * tell by, and its rules change, so it takes three things together: the
 * name with the Droplet's ID, which nobody picks by chance; that it applies
 * to that Droplet alone (or, once that's deleted, to none) and to no tag,
 * so changing or deleting it can't touch another machine; and that it holds
 * only the kind of rule Tramline makes, so nothing someone added is lost.
 */
const isPortsFirewall = (firewall: Firewall, droplet: string) =>
	firewall.name === `${PORTS_FIREWALL}-${droplet}` &&
	!(firewall.tags ?? []).length &&
	(firewall.droplet_ids ?? []).every((id) => String(id) === droplet) &&
	publicPortsOf(firewall) !== null;

/** The throwaway key's shape: an ed25519 key with Tramline's comment, which DigitalOcean keeps. */
const OUR_KEY = new RegExp(`^ssh-ed25519 [A-Za-z0-9+/]+=* ${SSH_KEY}$`);

const tagged = (droplet: Droplet) => droplet.tags?.includes(TAG) ?? false;

/** Hostnames: lowercase letters, digits and hyphens, starting with a letter, at most 63. */
export function dropletName(node: string) {
	return sanitizeMachineName(node, { maxLength: 63, fallback: 'tl', requireLetterStart: true });
}

/**
 * DigitalOcean emails a root password for a Droplet created without an SSH
 * key. This key's private half is never kept, so nobody can sign in, and
 * there is no password: Tramline needs no SSH.
 */
export const throwawaySshKey = () => createThrowawaySshKey({ type: 'ed25519', comment: SSH_KEY });

function status(droplet: Droplet): ProviderNode['status'] {
	if (droplet.status === 'active') return 'running';
	if (droplet.status === 'new') return 'provisioning';
	if (droplet.status === 'off' || droplet.status === 'archive') return 'stopped';
	return 'unknown';
}

const publicIpv4 = (droplet: Droplet) =>
	droplet.networks?.v4?.find((n) => n.type === 'public')?.ip_address ?? null;

const toNode = (droplet: Droplet): ProviderNode => ({
	id: String(droplet.id),
	name: droplet.name,
	region: droplet.region?.slug ?? null,
	status: status(droplet),
	address: publicIpv4(droplet),
	instructions: null
});

/** Droplet IDs are numbers; `createNode` returns them as strings. */
function dropletId(id: string) {
	if (!/^\d{1,16}$/.test(id)) throw new AdapterError(`${id} isn't a DigitalOcean Droplet ID`);
	return id;
}

/** DigitalOcean's sizes are all x86-64; this guards against one that isn't. */
const notX86 = (size: Size) => /\b(arm|arm64|aarch64)\b/i.test(`${size.slug} ${size.description}`);

export function digitalOceanAdapter(options: ClientOptions & { now?: () => Date } = {}) {
	const client = (creds: DigitalOceanCredentials) => new DigitalOceanClient(creds.token, options);
	const query = (value: string) => encodeURIComponent(value);

	async function find(api: DigitalOceanClient, id: string) {
		try {
			return (await api.get<{ droplet: Droplet }>(`droplets/${dropletId(id)}`)).droplet;
		} catch (error) {
			if (error instanceof DigitalOceanError && error.status === 404) return null;
			throw error;
		}
	}

	/** Tramline's firewalls with this name; throws when one with it isn't Tramline's. */
	async function firewallsNamed(api: DigitalOceanClient, kind: FirewallKind) {
		const named = (await api.list<Firewall>('firewalls', 'firewalls')).filter(
			(f) => f.name === kind.name
		);
		if (named.some((f) => !isOurs(f, kind))) {
			throw new AdapterError(
				`The firewall ${kind.name} wasn't created by Tramline (or its rules were changed), so it was left alone. Rename or delete it, then try again.`
			);
		}
		return named;
	}

	/** A firewall Tramline made, applied to its tags; returns it. */
	async function ensureFirewall(api: DigitalOceanClient, kind: FirewallKind) {
		const [found] = await firewallsNamed(api, kind);
		if (found) {
			const missing = kind.tags.filter((t) => !(found.tags ?? []).includes(t));
			if (missing.length) {
				await api.call('POST', `firewalls/${found.id}/tags`, { tags: missing });
			}
			return found;
		}
		const { firewall } = await api.call<{ firewall: Firewall }>('POST', 'firewalls', {
			name: kind.name,
			inbound_rules: kind.inbound,
			...(kind.outbound.length ? { outbound_rules: kind.outbound } : {}),
			...(kind.tags.length ? { tags: kind.tags } : {})
		});
		return firewall;
	}

	/** The firewalls with a Droplet's ports name: DigitalOcean isn't known to keep names unique. */
	const portsFirewalls = async (api: DigitalOceanClient, id: string) =>
		(await api.list<Firewall>('firewalls', 'firewalls')).filter(
			(f) => f.name === `${PORTS_FIREWALL}-${id}`
		);

	/** The same, but throws when one isn't Tramline's to change. */
	async function ownPortsFirewalls(api: DigitalOceanClient, id: string) {
		const named = await portsFirewalls(api, id);
		if (named.some((f) => !isPortsFirewall(f, id))) {
			throw new AdapterError(
				`The firewall ${PORTS_FIREWALL}-${id} wasn't created by Tramline (or it was changed), so it was left alone. Rename or delete it, then try again.`
			);
		}
		return named;
	}

	/**
	 * Takes a ports firewall off its Droplet, then deletes it. Taking it off is
	 * what closes the ports, so a token without `firewall:delete` (one made
	 * before Tramline needed it) only leaves an empty firewall behind, which
	 * opens nothing and is used again when the Droplet next has public ports.
	 */
	async function removeFirewall(api: DigitalOceanClient, firewall: Firewall) {
		const unless =
			(...statuses: number[]) =>
			(error: unknown) => {
				if (!(error instanceof DigitalOceanError && statuses.includes(error.status))) throw error;
			};
		if (firewall.droplet_ids?.length) {
			await api
				.call('DELETE', `firewalls/${firewall.id}/droplets`, { droplet_ids: firewall.droplet_ids })
				.catch(unless(404));
		}
		await api.call('DELETE', `firewalls/${firewall.id}`).catch(unless(403, 404));
	}

	/** Cleans up after a Droplet that's gone. Someone else's firewall stays. */
	async function removePortsFirewalls(api: DigitalOceanClient, id: string) {
		for (const firewall of await portsFirewalls(api, id)) {
			if (isPortsFirewall(firewall, id)) await removeFirewall(api, firewall);
		}
	}

	/** Waits until a firewall's changes are on its Droplet; until then a closed port may still be open. */
	const settled = (api: DigitalOceanClient, firewall: Firewall) =>
		pollUntil(
			async () => {
				const { firewall: now } = await api.get<{ firewall: Firewall }>(`firewalls/${firewall.id}`);
				if (now.status === 'failed') {
					throw new AdapterError(
						`DigitalOcean couldn’t put the firewall ${firewall.name} on its Droplet`
					);
				}
				return now.status === 'waiting' ? null : now;
			},
			{
				pollMs: options.pollMs ?? 2_000,
				timeoutMs: options.firewallTimeoutMs ?? 2 * 60_000,
				timeoutMessage: `DigitalOcean took too long to put the firewall ${firewall.name} on its Droplet`
			}
		);

	/** A firewall can only name a tag that exists. */
	async function ensureTag(api: DigitalOceanClient) {
		try {
			await api.get(`tags/${TAG}`);
			return;
		} catch (error) {
			if (!(error instanceof DigitalOceanError && error.status === 404)) throw error;
		}
		try {
			await api.call('POST', 'tags', { name: TAG });
		} catch (error) {
			// another create made it first
			if (!(error instanceof DigitalOceanError && error.status === 422)) throw error;
		}
	}

	/** The account's throwaway SSH key, so DigitalOcean emails no root password; returns its ID. */
	async function ensureSshKey(api: DigitalOceanClient) {
		const named = (await api.list<SshKey>('account/keys', 'ssh_keys')).filter(
			(k) => k.name === SSH_KEY
		);
		if (named.some((k) => !OUR_KEY.test(k.public_key.trim()))) {
			throw new AdapterError(
				`The SSH key ${SSH_KEY} wasn't created by Tramline, so it was left alone. Rename or delete it, then try again.`
			);
		}
		if (named[0]) return named[0].id;
		const { ssh_key } = await api.call<{ ssh_key: SshKey }>('POST', 'account/keys', {
			name: SSH_KEY,
			public_key: throwawaySshKey()
		});
		return ssh_key.id;
	}

	/** Deletes a Droplet, if it's still there; a 404 means it already went. */
	async function remove(api: DigitalOceanClient, id: number) {
		try {
			await api.call('DELETE', `droplets/${id}`);
		} catch (error) {
			if (!(error instanceof DigitalOceanError && error.status === 404)) throw error;
		}
	}

	const adapter = defineAdapter({
		meta: {
			id: 'digitalocean',
			name: 'DigitalOcean',
			icon: 'cloud',
			description: 'DigitalOcean Droplets in your account'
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
			// CPU and memory only: the disk stays, so the Droplet can move back down
			resize: { shrink: true, growsDisk: false, addressMayChange: false }
		},

		async validate(creds) {
			// a cheap read that the token must be allowed, and that finds a clash early
			const api = client(creds);
			const named = (await api.list<Firewall>('firewalls', 'firewalls')).filter(
				(f) => f.name === MESH_FIREWALL
			);
			if (named.some((f) => !isOurs(f, MESH))) {
				throw new AdapterError(
					`The account already has a firewall called ${MESH_FIREWALL} that Tramline didn't create. Rename or delete it, then try again.`
				);
			}
		},

		async listRegions(creds): Promise<Region[]> {
			const regions = await client(creds).list<DoRegion>('regions', 'regions');
			return (
				regions
					// cloud-init reads user data from the metadata service
					.filter((r) => r.available && (!r.features || r.features.includes('metadata')))
					.map((r) => ({ id: r.slug, name: `${r.slug} (${r.name})` }))
					.sort((a, b) => a.id.localeCompare(b.id))
			);
		},

		storage: spacesStorage<DigitalOceanCredentials>({
			client,
			spacesKey: (creds) =>
				creds.spacesAccessKey && creds.spacesSecretKey
					? { accessKeyId: creds.spacesAccessKey, secretAccessKey: creds.spacesSecretKey }
					: undefined,
			fetch: options.fetch,
			now: options.now
		}),

		async listOffers(creds, region): Promise<Offer[]> {
			const api = client(creds);
			const here = (await api.list<DoRegion>('regions', 'regions')).find(
				(r) => r.slug === region && r.available
			);
			if (!here) throw new AdapterError(`There is no region called ${region}`);
			const sizes = await api.list<Size>('sizes', 'sizes');
			return sizes
				.filter(
					(s) =>
						s.available &&
						s.regions.includes(region) &&
						(!here.sizes?.length || here.sizes.includes(s.slug)) &&
						// GPU Droplets need their own images, and aren't listed with the others
						!s.gpu_info &&
						!s.slug.startsWith('gpu-') &&
						!notX86(s) &&
						s.vcpus > 0 &&
						s.vcpus <= MAX_VCPUS &&
						s.memory > 0
				)
				.map((s) => {
					const finite = (n: number | null | undefined) =>
						typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
					const transfer = finite(s.transfer);
					return {
						id: s.slug,
						region,
						name: s.slug,
						vcpus: s.vcpus,
						memoryMb: s.memory,
						diskGb: s.disk > 0 ? s.disk : null,
						arch: 'amd64' as const,
						gpu: null,
						// billed by the second up to a monthly cap
						hourly: cappedHourly(finite(s.price_hourly), finite(s.price_monthly)),
						spotHourly: null,
						egressPerGb: EGRESS_PER_GB,
						includedEgressGb: transfer === null ? null : Math.round(transfer * GB_PER_TB)
					};
				})
				.sort(
					(a, b) =>
						a.vcpus - b.vcpus ||
						a.memoryMb - b.memoryMb ||
						(a.hourly ?? Infinity) - (b.hourly ?? Infinity) ||
						a.id.localeCompare(b.id)
				);
		},

		async createNode(creds, spec) {
			const api = client(creds);
			const name = dropletName(spec.name);

			// DigitalOcean allows two Droplets with one name; Tramline doesn't
			const { droplets } = await api.get<{ droplets: Droplet[] }>(`droplets?name=${query(name)}`);
			if (droplets.length) {
				throw new AdapterError(`The account already has a Droplet called ${name}`);
			}
			const size = (await api.list<Size>('sizes', 'sizes')).find((s) => s.slug === spec.offer);
			if (!size || size.gpu_info || size.slug.startsWith('gpu-')) {
				throw new AdapterError(`DigitalOcean has no size called ${spec.offer} that Tramline uses`);
			}
			await ensureTag(api);
			await ensureFirewall(api, MESH);
			const key = await ensureSshKey(api);

			const userData = cloudInit({
				url: spec.install.url,
				token: spec.install.token,
				publicAddress: METADATA_ADDRESS
			});
			const created = await api.call<{
				droplet: Droplet;
				links?: { actions?: { id: number }[] };
			}>('POST', 'droplets', {
				name,
				region: spec.region,
				size: spec.offer,
				image: creds.image,
				ssh_keys: [key],
				user_data: userData,
				// the mesh firewall applies to the tag
				tags: [TAG],
				// the mesh and edge use IPv4, which every Droplet with public networking has
				public_networking: true,
				ipv6: false,
				backups: false,
				monitoring: false,
				// no web console agent: nothing else installing packages while cloud-init does
				with_droplet_agent: false
			});
			const droplet = created.droplet;
			try {
				await api.wait(created.links?.actions?.[0]?.id, `create the Droplet ${name}`);
				const ready = (await find(api, String(droplet.id))) ?? droplet;
				return { ...toNode(ready), name, region: spec.region, status: 'provisioning' as const };
			} catch (error) {
				// nothing half-made is left behind, or billed
				await remove(api, droplet.id).catch(() => {});
				throw error;
			}
		},

		async getNode(creds, id) {
			const droplet = await find(client(creds), id);
			return droplet && tagged(droplet) ? toNode(droplet) : null;
		},

		async listNodes(creds) {
			const droplets = await client(creds).list<Droplet>(
				`droplets?tag_name=${query(TAG)}`,
				'droplets'
			);
			return droplets
				.filter(tagged)
				.sort((a, b) => a.id - b.id)
				.map(toNode);
		},

		async destroyNode(creds, id) {
			const api = client(creds);
			const droplet = await find(api, id);
			if (droplet) {
				if (!tagged(droplet)) {
					throw new AdapterError(
						`${droplet.name} wasn't created by Tramline, so it was left alone`
					);
				}
				await remove(api, droplet.id);
			}
			// also when the Droplet is already gone: an earlier try may have stopped here
			await removePortsFirewalls(api, id);
		},

		// a power cycle is a hard reset; a Droplet that's off is powered on instead
		// https://docs.digitalocean.com/reference/api/digitalocean/#tag/Droplet-Actions
		async restart(creds, id) {
			const api = client(creds);
			const droplet = await find(api, id);
			if (!droplet) throw new AdapterError(`There is no Droplet ${id}`);
			if (!tagged(droplet)) {
				throw new AdapterError(`${droplet.name} wasn't created by Tramline, so it was left alone`);
			}
			const type = droplet.status === 'off' ? 'power_on' : 'power_cycle';
			const { action } = await api.call<{ action: { id: number } }>(
				'POST',
				`droplets/${droplet.id}/actions`,
				{ type }
			);
			await api.wait(action.id, `restart the Droplet ${droplet.name}`);
		},

		// shut down, resize CPU and memory only (disk: false), power on
		// https://docs.digitalocean.com/reference/api/digitalocean/#tag/Droplet-Actions/operation/dropletActions_post
		async resize(creds, id, offer) {
			const api = client(creds);
			const droplet = await find(api, id);
			if (!droplet) throw new AdapterError(`There is no Droplet ${id}`);
			if (!tagged(droplet)) {
				throw new AdapterError(`${droplet.name} wasn't created by Tramline, so it was left alone`);
			}
			// checked before the Droplet is stopped
			const region = droplet.region?.slug ?? '';
			const size = (await api.list<Size>('sizes', 'sizes')).find((s) => s.slug === offer);
			if (!size || !size.available || !size.regions.includes(region)) {
				throw new AdapterError(`There is no size ${offer} in ${region}`);
			}
			if (size.gpu_info || size.slug.startsWith('gpu-') || notX86(size)) {
				throw new AdapterError(
					`${offer} needs an image of its own, so add a node of that size instead`
				);
			}
			if (droplet.disk && size.disk < droplet.disk) {
				throw new AdapterError(
					`${offer}'s ${size.disk} GB disk can't hold ${droplet.name}'s ${droplet.disk} GB one`
				);
			}
			const act = async (body: Record<string, unknown>, what: string) => {
				const { action } = await api.call<{ action: { id: number } }>(
					'POST',
					`droplets/${droplet.id}/actions`,
					body
				);
				await api.wait(action.id, what);
			};
			const start = () => act({ type: 'power_on' }, `power on the Droplet ${droplet.name}`);
			const current = droplet.size_slug;
			if (current === offer) {
				// an earlier change may have left it off
				if (droplet.status === 'off') await start();
				return;
			}
			const stop = async () => {
				if (droplet.status === 'off') return;
				// a clean shutdown first, so databases stop cleanly; the power is cut
				// only if that fails
				try {
					await act({ type: 'shutdown' }, `shut down the Droplet ${droplet.name}`);
				} catch {
					// it didn't go down by itself
				}
				if ((await find(api, id))?.status !== 'off') {
					await act({ type: 'power_off' }, `power off the Droplet ${droplet.name}`);
				}
			};
			const setSize = (size: string) =>
				act({ type: 'resize', size, disk: false }, `resize the Droplet ${droplet.name} to ${size}`);
			await resizeStopped({
				name: droplet.name,
				stop,
				change: () => setSize(offer),
				undo: async () => {
					if (current) await setSize(current);
				},
				start,
				retryMs: options.pollMs
			});
		},

		async setEdge(creds, id, open) {
			const api = client(creds);
			const droplet = await find(api, id);
			if (!droplet) {
				// a machine that's gone has nothing open
				if (open) throw new AdapterError(`There is no Droplet ${id}`);
				return;
			}
			if (!tagged(droplet)) {
				throw new AdapterError(`${droplet.name} wasn't created by Tramline, so it was left alone`);
			}
			const has = (f: Firewall) => (f.droplet_ids ?? []).includes(droplet.id);
			const body = { droplet_ids: [droplet.id] };
			if (open) {
				const firewall = await ensureFirewall(api, EDGE);
				if (!has(firewall)) await api.call('POST', `firewalls/${firewall.id}/droplets`, body);
				return;
			}
			for (const firewall of (await firewallsNamed(api, EDGE)).filter(has)) {
				await api.call('DELETE', `firewalls/${firewall.id}/droplets`, body);
			}
		},

		// a firewall of the Droplet's own, next to the mesh's and the edge's: DigitalOcean combines
		// them, and a PUT swaps the whole rule list at once, so a port that stays never closes
		// https://docs.digitalocean.com/reference/api/digitalocean/#tag/Firewalls/operation/firewalls_update
		async setPorts(creds, id, ports) {
			const api = client(creds);
			const wanted = portSources(ports);
			const rules = portRules(wanted);
			const droplet = await find(api, id);
			if (!droplet) {
				// a machine that's gone has nothing open
				if (rules.length) throw new AdapterError(`There is no Droplet ${id}`);
				await removePortsFirewalls(api, id);
				return;
			}
			if (!tagged(droplet)) {
				throw new AdapterError(`${droplet.name} wasn't created by Tramline, so it was left alone`);
			}
			const [found, ...spare] = await ownPortsFirewalls(api, String(droplet.id));
			if (!rules.length) {
				for (const firewall of found ? [found, ...spare] : []) await removeFirewall(api, firewall);
				return;
			}
			// a PUT resets what it leaves out, so this is all of it
			const body = {
				name: `${PORTS_FIREWALL}-${droplet.id}`,
				inbound_rules: rules,
				droplet_ids: [droplet.id]
			};
			if (!found) {
				const made = await api.call<{ firewall: Firewall }>('POST', 'firewalls', body);
				await settled(api, made.firewall);
				return;
			}
			const same =
				JSON.stringify(publicPortsOf(found)) === JSON.stringify(wanted) &&
				(found.droplet_ids ?? []).length > 0;
			// one that failed is sent again
			if (!same || found.status === 'failed') {
				await api.call('PUT', `firewalls/${found.id}`, body);
			}
			await settled(api, found);
			// two calls at once may each have made one; a spare would keep its ports open
			for (const firewall of spare) await removeFirewall(api, firewall);
		}
	});
	return adapter;
}

export const digitalocean = digitalOceanAdapter();
