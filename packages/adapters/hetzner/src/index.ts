import {
	AdapterError,
	cloudInit,
	defineAdapter,
	pollUntil,
	resizeStopped,
	sanitizeMachineName,
	type Arch,
	type Offer,
	type ProviderNode,
	type Region,
	portSources,
	type PortSources
} from '@tramline/adapter-sdk';
import { throwawaySshKey as createThrowawaySshKey } from '@tramline/adapter-sdk/ssh';
import { z } from 'zod';
import { HetznerClient, HetznerError, type Action, type ClientOptions } from './client';
import { dollars } from './currency';
import { hetznerStorage } from './storage';

/**
 * Hetzner Cloud: one server per node, from Ubuntu 24.04 (the x86 or Arm
 * build, to match the size), with cloud-init `user_data`. Each server gets a
 * Primary IPv4 that is created first, so the node offers it as its mesh
 * endpoint from the start; the IP is deleted with the server.
 *
 * Servers and their IPs carry the `tramline=node` label; the adapter only
 * ever lists and deletes labelled ones. Every server gets the firewall
 * `tramline-mesh`, which lets in UDP 51820 and nothing else. An edge node
 * also gets `tramline-edge`, which lets in TCP 80 and 443; Hetzner combines
 * the rules of every firewall on a server. A machine whose services have public
 * ports gets a firewall of its own, `tramline-ports-<server ID>`, for as long as
 * they do. See docs/adapters/hetzner.md.
 */

export const LABEL = 'tramline';
export const MESH_PORT = 51820;
export const MESH_FIREWALL = 'tramline-mesh';
export const EDGE_FIREWALL = 'tramline-edge';
/** Each machine's own firewall for its services' public ports, before its ID. */
export const PORTS_FIREWALL = 'tramline-ports';
/** The ports an edge node serves public domains on. */
export const EDGE_PORTS = ['80', '443'];
export const SSH_KEY = 'tramline-no-login';
export const DEFAULT_IMAGE = 'ubuntu-24.04';
const ANYWHERE = ['0.0.0.0/0', '::/0'];

/**
 * Hetzner's limits on a firewall and a server. All of a firewall's inbound
 * rules for one source count as one effective rule.
 * https://docs.hetzner.com/cloud/firewalls/faq/
 * https://docs.hetzner.cloud/reference/cloud#firewall-actions-set-rules
 */
export const MAX_RULES = 50;
export const MAX_EFFECTIVE_RULES = 500;
export const MAX_SOURCES_PER_RULE = 100;
export const MAX_FIREWALLS_PER_SERVER = 5;

const credentials = z.object({
	token: z.string().trim().min(1).regex(/^\S+$/, 'API token cannot contain whitespace').meta({
		title: 'API token',
		description:
			'From the project’s Security → API tokens, with Read & Write. Tramline keeps it encrypted.',
		secret: true
	}),
	image: z
		.string()
		.trim()
		.regex(/^[a-z0-9][a-z0-9.-]*$/, 'Use a system image’s name, like ubuntu-24.04')
		.default(DEFAULT_IMAGE)
		.meta({
			description:
				'A system image with cloud-init, by name. Tramline picks its x86 or Arm build to match the size.'
		}),
	s3AccessKey: z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9]{16,128}$/, 'Paste the S3 access key')
		.optional()
		.meta({
			title: 'S3 access key (for buckets)',
			description:
				'Optional: from the project’s Security → S3 credentials, for buckets. It reaches every bucket in the project, and every service using a bucket here shares it, so use a project only Tramline uses. Leave both blank if you don’t want buckets on Hetzner.'
		}),
	s3SecretKey: z.string().trim().min(1).optional().meta({ title: 'S3 secret key', secret: true })
});

export type HetznerCredentials = z.infer<typeof credentials>;

/** Up to 16 vCPUs, like the other clouds' general-purpose sizes. */
const MAX_VCPUS = 16;

const ARCH: Record<string, Arch> = { x86: 'amd64', arm: 'arm64' };

type Labels = Record<string, string>;

interface ServerType {
	id: number;
	name: string;
	cores: number;
	/** GB */
	memory: number;
	/** GB */
	disk: number;
	architecture: string;
	/** Older responses only; `locations[].deprecation` replaced it. */
	deprecated?: boolean;
	prices: { location: string; price_hourly: { net: string; gross: string } }[];
	locations?: { name: string; deprecation: unknown; available?: boolean }[];
}

interface Server {
	id: number;
	name: string;
	status: string;
	labels?: Labels;
	location?: { name: string };
	server_type?: { name: string; architecture?: string; disk?: number };
	/** GB; it stays when the type changes without upgrade_disk. */
	primary_disk_size?: number;
	public_net?: {
		ipv4?: { id?: number; ip: string } | null;
		firewalls?: { id: number; status?: string }[];
	};
}

interface Rule {
	description?: string | null;
	direction: 'in' | 'out';
	protocol: string;
	port?: string | null;
	source_ips?: string[];
	destination_ips?: string[];
}

interface Firewall {
	id: number;
	name: string;
	labels?: Labels;
	rules?: Rule[];
	applied_to?: { type: string; server?: { id: number } | null }[];
}

interface PrimaryIp {
	id: number;
	ip: string;
	labels?: Labels;
	assignee_id?: number | null;
}

const MESH_RULES: Rule[] = [
	{
		description: 'Tramline: nodes reach each other’s WireGuard mesh',
		direction: 'in',
		protocol: 'udp',
		port: String(MESH_PORT),
		source_ips: ANYWHERE
	}
];

const EDGE_RULES: Rule[] = EDGE_PORTS.map((port) => ({
	description: 'Tramline: edge nodes serve public domains',
	direction: 'in',
	protocol: 'tcp',
	port,
	source_ips: ANYWHERE
}));

/** A firewall's rules for public ports; throws when Hetzner has no room for them. */
function portRules(ports: PortSources[]): Rule[] {
	const rules = ports.flatMap(({ port, sources }) => {
		const chunks: string[][] = [];
		for (let i = 0; i < sources.length; i += MAX_SOURCES_PER_RULE) {
			chunks.push(sources.slice(i, i + MAX_SOURCES_PER_RULE));
		}
		return chunks.map((source_ips) => ({
			description: 'Tramline: a service’s public port',
			direction: 'in' as const,
			protocol: 'tcp',
			port: String(port),
			source_ips
		}));
	});
	if (rules.length > MAX_RULES) {
		throw new AdapterError(
			`Hetzner Cloud allows ${MAX_RULES} rules in a firewall, and this server's public ports need ${rules.length}. Open fewer ports on it.`
		);
	}
	const sources = new Set(ports.flatMap((p) => p.sources)).size;
	if (sources > MAX_EFFECTIVE_RULES) {
		throw new AdapterError(
			`Hetzner Cloud allows ${MAX_EFFECTIVE_RULES} different addresses in a firewall, and this server's public ports list ${sources}. Combine some into ranges.`
		);
	}
	return rules;
}

/** Rules as a string, whatever order Hetzner gives them in. */
const rulesKey = (rules: Rule[]) =>
	JSON.stringify(
		rules
			.map((r) =>
				[r.direction, r.protocol, r.port ?? '', ...[...(r.source_ips ?? [])].sort()].join()
			)
			.sort()
	);

const ours = (labels: Labels | undefined, kind: string) => labels?.[LABEL] === kind;

/** Hostnames: lowercase letters, digits and hyphens, starting with a letter, at most 63. */
export function serverName(node: string) {
	return sanitizeMachineName(node, { maxLength: 63, fallback: 'tl', requireLetterStart: true });
}

/**
 * Hetzner generates a root password for a server created without an SSH
 * key. This key's private half is never kept, so nobody can sign in, and
 * there is no password: Tramline needs no SSH.
 */
const throwawaySshKey = () => createThrowawaySshKey({ type: 'ed25519', comment: SSH_KEY });

function status(server: Server): ProviderNode['status'] {
	if (server.status === 'running') return 'running';
	if (['initializing', 'starting', 'rebuilding', 'migrating'].includes(server.status)) {
		return 'provisioning';
	}
	if (['stopping', 'off', 'deleting'].includes(server.status)) return 'stopped';
	return 'unknown';
}

const toNode = (server: Server): ProviderNode => ({
	id: String(server.id),
	name: server.name,
	region: server.location?.name ?? null,
	status: status(server),
	address: server.public_net?.ipv4?.ip ?? null,
	instructions: null
});

/** Server IDs are numbers; `createNode` returns them as strings. */
function serverId(id: string) {
	if (!/^\d{1,16}$/.test(id)) throw new AdapterError(`${id} isn't a Hetzner Cloud server ID`);
	return id;
}

const sameRule = (a: Rule, b: Rule) =>
	a.direction === b.direction && a.protocol === b.protocol && (a.port ?? null) === (b.port ?? null);

/** How long a server may take to shut down before a resize cuts its power. */
const SHUTDOWN_MS = 2 * 60_000;

export function hetznerAdapter(options: ClientOptions = {}) {
	const client = (creds: HetznerCredentials) => new HetznerClient(creds.token, options);
	const toUsd = dollars({ fetch: options.fetch });
	const query = (value: string) => encodeURIComponent(value);

	async function find(api: HetznerClient, id: string) {
		try {
			return (await api.get<{ server: Server }>(`servers/${serverId(id)}`)).server;
		} catch (error) {
			if (error instanceof HetznerError && error.status === 404) return null;
			throw error;
		}
	}

	async function waitAll(api: HetznerClient, actions: Action[] | undefined) {
		for (const action of actions ?? []) await api.wait(action);
	}

	const findFirewall = async (api: HetznerClient, name: string) =>
		(await api.get<{ firewalls: Firewall[] }>(`firewalls?name=${query(name)}`)).firewalls[0] ??
		null;

	/** A firewall Tramline made, with at least these rules; returns its ID. */
	async function ensureFirewall(api: HetznerClient, name: string, rules: Rule[], retry = true) {
		const found = await findFirewall(api, name);
		if (found && !ours(found.labels, 'network')) {
			throw new AdapterError(
				`The firewall ${name} wasn't created by Tramline, so it was left alone. Rename or delete it, then try again.`
			);
		}
		if (found) {
			const missing = rules.filter((rule) => !found.rules?.some((r) => sameRule(r, rule)));
			if (missing.length) {
				// rules someone else added stay
				const result = await api.call<{ actions?: Action[] }>(
					'POST',
					`firewalls/${found.id}/actions/set_rules`,
					{ rules: [...(found.rules ?? []), ...missing] }
				);
				await waitAll(api, result.actions);
			}
			return found.id;
		}
		try {
			const created = await api.call<{ firewall: Firewall; actions?: Action[] }>(
				'POST',
				'firewalls',
				{ name, labels: { [LABEL]: 'network' }, rules }
			);
			await waitAll(api, created.actions);
			return created.firewall.id;
		} catch (error) {
			// another create made it first
			if (retry && error instanceof HetznerError && error.code === 'uniqueness_error') {
				return ensureFirewall(api, name, rules, false);
			}
			throw error;
		}
	}

	/** A machine's own firewall for public ports, and whether Tramline made it for that machine alone. */
	async function findPortsFirewall(api: HetznerClient, id: string) {
		const firewall = await findFirewall(api, `${PORTS_FIREWALL}-${id}`);
		if (!firewall) return null;
		const elsewhere = (firewall.applied_to ?? []).some(
			(to) => to.type !== 'server' || String(to.server?.id) !== id
		);
		return { firewall, mine: ours(firewall.labels, 'ports'), elsewhere };
	}

	/** The same, but throws when it isn't Tramline's to change. */
	async function ownPortsFirewall(api: HetznerClient, id: string) {
		const found = await findPortsFirewall(api, id);
		if (!found) return null;
		const { firewall, mine, elsewhere } = found;
		if (!mine) {
			throw new AdapterError(
				`The firewall ${firewall.name} wasn't created by Tramline, so it was left alone. Rename or delete it, then try again.`
			);
		}
		if (elsewhere) {
			throw new AdapterError(
				`The firewall ${firewall.name} is applied to more than its own server, so it was left alone. Remove it from the others, then try again.`
			);
		}
		return firewall;
	}

	/** Deletes a firewall that's off its server; Hetzner may take a moment to notice that it is. */
	async function deleteFirewall(api: HetznerClient, firewall: Firewall) {
		await pollUntil(
			async () => {
				try {
					await api.call('DELETE', `firewalls/${firewall.id}`);
				} catch (error) {
					if (error instanceof HetznerError && error.code === 'resource_in_use') return null;
					if (!(error instanceof HetznerError && error.status === 404)) throw error;
				}
				return true;
			},
			{
				pollMs: options.pollMs ?? 2_000,
				timeoutMs: options.detachTimeoutMs ?? 60_000,
				timeoutMessage: `Hetzner Cloud still has the firewall ${firewall.name} in use, so it couldn’t be deleted`
			}
		);
	}

	/** Cleans up after a server that's gone. Someone else's firewall stays. */
	async function removePortsFirewall(api: HetznerClient, id: string) {
		const found = await findPortsFirewall(api, id);
		if (found?.mine && !found.elsewhere) await deleteFirewall(api, found.firewall);
	}

	const onServer = (server: Server) => [{ type: 'server', server: { id: server.id } }];

	/** Applies a firewall to a server, or takes it off; fine when that's how it is already. */
	async function applyFirewall(api: HetznerClient, firewall: number, server: Server, on: boolean) {
		const resources = onServer(server);
		try {
			const result = await api.call<{ actions?: Action[] }>(
				'POST',
				`firewalls/${firewall}/actions/${on ? 'apply_to_resources' : 'remove_from_resources'}`,
				on ? { apply_to: resources } : { remove_from: resources }
			);
			await waitAll(api, result.actions);
		} catch (error) {
			const done = on ? 'firewall_already_applied' : 'firewall_resource_not_found';
			if (error instanceof HetznerError && error.code === done) return;
			throw error;
		}
	}

	/** Makes the server's ports firewall if it has none, and gives it exactly these rules. */
	async function openPorts(
		api: HetznerClient,
		server: Server,
		rules: Rule[],
		retry = true
	): Promise<void> {
		const found = await ownPortsFirewall(api, String(server.id));
		const applied = server.public_net?.firewalls ?? [];
		const here = applied.find((f) => f.id === found?.id);
		if (!here && applied.length >= MAX_FIREWALLS_PER_SERVER) {
			throw new AdapterError(
				`${server.name} has ${applied.length} firewalls, the most Hetzner Cloud allows, and its public ports need one. Remove one of your own from it, then try again.`
			);
		}
		if (found) {
			// the rules first, so applying it never opens what an earlier call left in it. Hetzner
			// keeps rules it hasn't put on the server yet as "pending": those are sent again
			if (rulesKey(found.rules ?? []) !== rulesKey(rules) || (here && here.status !== 'applied')) {
				const result = await api.call<{ actions?: Action[] }>(
					'POST',
					`firewalls/${found.id}/actions/set_rules`,
					{ rules }
				);
				await waitAll(api, result.actions);
			}
			if (!here) await applyFirewall(api, found.id, server, true);
			return;
		}
		try {
			const created = await api.call<{ actions?: Action[] }>('POST', 'firewalls', {
				name: `${PORTS_FIREWALL}-${server.id}`,
				labels: { [LABEL]: 'ports' },
				rules,
				apply_to: onServer(server)
			});
			await waitAll(api, created.actions);
		} catch (error) {
			// another call for this server made it first
			if (retry && error instanceof HetznerError && error.code === 'uniqueness_error') {
				return openPorts(api, server, rules, false);
			}
			if (error instanceof HetznerError && error.code === 'resource_limit_exceeded') {
				throw new AdapterError(
					'The account has reached Hetzner Cloud’s limit of 50 firewalls across its projects, and each server with public ports needs one. Delete firewalls you don’t use, then try again.'
				);
			}
			throw error;
		}
	}

	/** The project's throwaway SSH key, so Hetzner makes no root password. */
	async function ensureSshKey(api: HetznerClient, retry = true): Promise<void> {
		const { ssh_keys } = await api.get<{ ssh_keys: { id: number; labels?: Labels }[] }>(
			`ssh_keys?name=${SSH_KEY}`
		);
		const found = ssh_keys[0];
		if (found && !ours(found.labels, 'key')) {
			throw new AdapterError(
				`The SSH key ${SSH_KEY} wasn't created by Tramline, so it was left alone. Rename or delete it, then try again.`
			);
		}
		if (found) return;
		try {
			await api.call('POST', 'ssh_keys', {
				name: SSH_KEY,
				public_key: throwawaySshKey(),
				labels: { [LABEL]: 'key' }
			});
		} catch (error) {
			if (retry && error instanceof HetznerError && error.code === 'uniqueness_error') {
				return ensureSshKey(api, false);
			}
			throw error;
		}
	}

	async function imageFor(api: HetznerClient, name: string, architecture: string) {
		const { images } = await api.get<{ images: { id: number }[] }>(
			`images?type=system&status=available&name=${query(name)}&architecture=${query(architecture)}`
		);
		if (!images[0]) {
			throw new AdapterError(`Hetzner Cloud has no ${architecture} system image called ${name}`);
		}
		return images[0].id;
	}

	/** Deletes a Primary IP Tramline made, if it's still there and unused. */
	async function removeIp(api: HetznerClient, id: number) {
		try {
			const { primary_ip } = await api.get<{ primary_ip: PrimaryIp }>(`primary_ips/${id}`);
			if (ours(primary_ip.labels, 'node') && !primary_ip.assignee_id) {
				await api.call('DELETE', `primary_ips/${id}`);
			}
		} catch (error) {
			if (!(error instanceof HetznerError && error.status === 404)) throw error;
		}
	}

	const adapter = defineAdapter({
		meta: {
			id: 'hetzner',
			name: 'Hetzner Cloud',
			icon: 'cloud',
			description: 'Hetzner Cloud servers in your project'
		},
		credentials,
		capabilities: {
			spot: false,
			arch: ['amd64', 'arm64'],
			autoProvision: true,
			gpus: false,
			inventory: true,
			edgePorts: true,
			publicPorts: true,
			restart: true,
			// the disk stays as it is, so the server can move back to a smaller type;
			// its primary IP stays with it
			resize: { shrink: true, growsDisk: false, addressMayChange: false }
		},

		storage: hetznerStorage<HetznerCredentials>({
			s3Key: (creds) =>
				creds.s3AccessKey && creds.s3SecretKey
					? { accessKeyId: creds.s3AccessKey, secretAccessKey: creds.s3SecretKey }
					: undefined,
			fetch: options.fetch,
			now: options.now,
			toUsd
		}),

		async validate(creds) {
			// a cheap read that the token must be allowed, and that finds a clash early
			const found = await findFirewall(client(creds), MESH_FIREWALL);
			if (found && !ours(found.labels, 'network')) {
				throw new AdapterError(
					`The project already has a firewall called ${MESH_FIREWALL} that Tramline didn't create. Rename or delete it, then try again.`
				);
			}
		},

		async listRegions(creds): Promise<Region[]> {
			const locations = await client(creds).list<{ name: string; city?: string }>(
				'locations',
				'locations'
			);
			return locations
				.map((l) => ({ id: l.name, name: l.city ? `${l.name} (${l.city})` : l.name }))
				.sort((a, b) => a.id.localeCompare(b.id));
		},

		async listOffers(creds, region): Promise<Offer[]> {
			const api = client(creds);
			const { locations } = await api.get<{ locations: unknown[] }>(
				`locations?name=${query(region)}`
			);
			if (!locations.length) throw new AdapterError(`There is no region called ${region}`);
			const types = await api.list<ServerType>('server_types', 'server_types');
			// prices are in the account's currency; a size is listed without one rather than in euros
			const rate = await api.get<{ pricing: { currency: string } }>('pricing').then(
				(r) => toUsd(r.pricing.currency),
				() => null
			);
			return types
				.filter((t) => {
					const here = t.locations?.find((l) => l.name === region);
					return (
						here &&
						!here.deprecation &&
						here.available !== false &&
						!t.deprecated &&
						ARCH[t.architecture] &&
						t.cores <= MAX_VCPUS
					);
				})
				.sort(
					(a, b) =>
						a.cores - b.cores ||
						a.memory - b.memory ||
						(a.architecture === b.architecture ? 0 : a.architecture === 'x86' ? -1 : 1) ||
						a.name.localeCompare(b.name)
				)
				.map((t) => {
					// net (without VAT), per hour, in the account's currency
					const price = t.prices.find((p) => p.location === region)?.price_hourly.net;
					const net = price === undefined ? NaN : Number(price);
					const hourly = rate === null ? NaN : Math.round(net * rate * 1e6) / 1e6;
					return {
						id: t.name,
						region,
						name: t.name,
						vcpus: t.cores,
						memoryMb: Math.round(t.memory * 1024),
						diskGb: t.disk,
						arch: ARCH[t.architecture]!,
						gpu: null,
						hourly: Number.isFinite(hourly) && hourly >= 0 ? hourly : null,
						spotHourly: null,
						egressPerGb: null
					};
				});
		},

		async createNode(creds, spec) {
			const api = client(creds);
			const name = serverName(spec.name);
			const location = spec.region;
			const labels = { [LABEL]: 'node' };

			const { servers } = await api.get<{ servers: Server[] }>(`servers?name=${query(name)}`);
			if (servers.length) {
				throw new AdapterError(`The project already has a server called ${name}`);
			}
			const { server_types } = await api.get<{ server_types: ServerType[] }>(
				`server_types?name=${query(spec.offer)}`
			);
			const type = server_types[0];
			if (!type) throw new AdapterError(`Hetzner Cloud has no size called ${spec.offer}`);
			const image = await imageFor(api, creds.image, type.architecture);
			const firewall = await ensureFirewall(api, MESH_FIREWALL, MESH_RULES);
			await ensureSshKey(api);

			// an address a failed create left behind would block the name
			const ipName = `${name}-ipv4`;
			const { primary_ips } = await api.get<{ primary_ips: PrimaryIp[] }>(
				`primary_ips?name=${query(ipName)}`
			);
			if (primary_ips[0]) {
				if (!ours(primary_ips[0].labels, 'node') || primary_ips[0].assignee_id) {
					throw new AdapterError(`The project already has a Primary IP called ${ipName}`);
				}
				await api.call('DELETE', `primary_ips/${primary_ips[0].id}`);
			}

			let ip: PrimaryIp | null = null;
			let server: Server | null = null;
			try {
				const createdIp = await api.call<{ primary_ip: PrimaryIp; action?: Action | null }>(
					'POST',
					'primary_ips',
					{
						name: ipName,
						type: 'ipv4',
						location,
						assignee_type: 'server',
						// deleted with the server
						auto_delete: true,
						labels
					}
				);
				ip = createdIp.primary_ip;
				await api.wait(createdIp.action);
				const userData = cloudInit({
					url: spec.install.url,
					token: spec.install.token,
					// the address is known before the server boots, so no metadata lookup
					publicAddress: /^\d{1,3}(\.\d{1,3}){3}$/.test(ip.ip) ? `echo ${ip.ip}` : undefined
				});
				const created = await api.call<{ server: Server; action: Action }>('POST', 'servers', {
					name,
					server_type: spec.offer,
					// an ID as a string; a name could match both the x86 and the Arm build
					image: String(image),
					location,
					start_after_create: true,
					ssh_keys: [SSH_KEY],
					user_data: userData,
					labels,
					firewalls: [{ firewall }],
					// the mesh and edge use IPv4, and an unused IPv6 address would be one more thing to clean up
					public_net: { enable_ipv4: true, enable_ipv6: false, ipv4: ip.id }
				});
				server = created.server;
				await api.wait(created.action);
				return {
					id: String(server.id),
					name,
					region: location,
					status: 'provisioning' as const,
					address: ip.ip,
					instructions: null
				};
			} catch (error) {
				// nothing half-made is left behind, or billed
				if (server) {
					await api
						.call<{ action?: Action }>('DELETE', `servers/${server.id}`)
						.then((result) => api.wait(result?.action))
						.catch(() => {});
				}
				if (ip) await removeIp(api, ip.id).catch(() => {});
				if (error instanceof HetznerError && error.code === 'uniqueness_error') {
					throw new AdapterError(`The project already has a server called ${name}`);
				}
				throw error;
			}
		},

		async getNode(creds, id) {
			const server = await find(client(creds), id);
			return server && ours(server.labels, 'node') ? toNode(server) : null;
		},

		async listNodes(creds) {
			const servers = await client(creds).list<Server>(
				`servers?label_selector=${query(`${LABEL}=node`)}`,
				'servers'
			);
			return servers
				.filter((s) => ours(s.labels, 'node'))
				.sort((a, b) => a.id - b.id)
				.map(toNode);
		},

		async destroyNode(creds, id) {
			const api = client(creds);
			const server = await find(api, id);
			if (server) {
				if (!ours(server.labels, 'node')) {
					throw new AdapterError(`${server.name} wasn't created by Tramline, so it was left alone`);
				}
				try {
					const result = await api.call<{ action?: Action }>('DELETE', `servers/${server.id}`);
					await api.wait(result?.action);
				} catch (error) {
					if (!(error instanceof HetznerError && error.status === 404)) throw error;
				}
			}
			// after the server, as a firewall in use can't be deleted; and when the
			// server is already gone, as an earlier try may have stopped here
			await removePortsFirewall(api, id);
		},

		// a reset is a hard one, like the reset button; a server that's off is powered on
		// https://docs.hetzner.cloud/reference/cloud#server-actions-reset-a-server
		async restart(creds, id) {
			const api = client(creds);
			const server = await find(api, id);
			if (!server) throw new AdapterError(`There is no server ${id}`);
			if (!ours(server.labels, 'node')) {
				throw new AdapterError(`${server.name} wasn't created by Tramline, so it was left alone`);
			}
			const command = server.status === 'off' ? 'poweron' : 'reset';
			const result = await api.call<{ action?: Action }>(
				'POST',
				`servers/${server.id}/actions/${command}`
			);
			await api.wait(result?.action);
		},

		// shut down, change the type keeping the disk, power on
		// https://docs.hetzner.cloud/reference/cloud#server-actions-change-the-type-of-a-server
		async resize(creds, id, offer) {
			const api = client(creds);
			const server = await find(api, id);
			if (!server) throw new AdapterError(`There is no server ${id}`);
			if (!ours(server.labels, 'node')) {
				throw new AdapterError(`${server.name} wasn't created by Tramline, so it was left alone`);
			}
			const typeNamed = async (name: string) =>
				(
					await api.get<{ server_types: ServerType[] }>(`server_types?name=${query(name)}`)
				).server_types.find((t) => t.name === name);
			// checked before the server is stopped
			const type = await typeNamed(offer);
			const location = server.location?.name;
			const there = type?.locations?.find((l) => l.name === location);
			if (!type || (type.locations && (!there || there.deprecation || there.available === false))) {
				throw new AdapterError(`There is no size ${offer} in ${location}`);
			}
			const current = server.server_type?.name;
			const act = async (command: string, body?: unknown) =>
				api.wait(
					(
						await api.call<{ action?: Action }>(
							'POST',
							`servers/${server.id}/actions/${command}`,
							body
						)
					)?.action
				);
			if (current === offer) {
				// an earlier change may have left it off
				if (server.status === 'off') await act('poweron');
				return;
			}
			const now = current ? await typeNamed(current) : undefined;
			if (now && now.architecture !== type.architecture) {
				throw new AdapterError(
					`${offer} is ${type.architecture} and ${server.name} is ${now.architecture}, so its disk won't boot on it`
				);
			}
			const disk = server.primary_disk_size ?? now?.disk ?? 0;
			if (type.disk < disk) {
				throw new AdapterError(
					`${offer}'s ${type.disk} GB disk can't hold ${server.name}'s ${disk} GB one`
				);
			}
			const stop = async () => {
				if (server.status === 'off') return;
				// the OS is asked to shut down first, so databases stop cleanly; past
				// two minutes the power is cut
				// https://docs.hetzner.cloud/reference/cloud#server-actions-shutdown-a-server
				await act('shutdown');
				const deadline = Date.now() + SHUTDOWN_MS;
				while ((await find(api, id))?.status !== 'off') {
					if (Date.now() > deadline) {
						await act('poweroff');
						break;
					}
					await new Promise((r) => setTimeout(r, options.pollMs ?? 2_000));
				}
			};
			const setType = (size: string) =>
				act('change_type', { server_type: size, upgrade_disk: false });
			await resizeStopped({
				name: server.name,
				stop,
				change: () => setType(offer),
				undo: async () => {
					if (current) await setType(current);
				},
				start: () => act('poweron'),
				retryMs: options.pollMs
			});
		},

		async setEdge(creds, id, open) {
			const api = client(creds);
			const server = await find(api, id);
			if (!server) {
				// a machine that's gone has nothing open
				if (open) throw new AdapterError(`There is no server ${id}`);
				return;
			}
			if (!ours(server.labels, 'node')) {
				throw new AdapterError(`${server.name} wasn't created by Tramline, so it was left alone`);
			}
			let firewall: number;
			if (open) {
				firewall = await ensureFirewall(api, EDGE_FIREWALL, EDGE_RULES);
			} else {
				const found = await findFirewall(api, EDGE_FIREWALL);
				if (!found) return;
				firewall = found.id;
			}
			const applied = (server.public_net?.firewalls ?? []).some((f) => f.id === firewall);
			if (applied === open) return;
			await applyFirewall(api, firewall, server, open);
		},

		// a firewall of the server's own, next to the mesh's and the edge's: Hetzner combines them,
		// and set_rules swaps its whole list at once, so a port that stays never closes
		// https://docs.hetzner.cloud/reference/cloud#firewall-actions-set-rules
		async setPorts(creds, id, ports) {
			const api = client(creds);
			const rules = portRules(portSources(ports));
			const server = await find(api, id);
			if (!server) {
				// a machine that's gone has nothing open
				if (rules.length) throw new AdapterError(`There is no server ${id}`);
				await removePortsFirewall(api, id);
				return;
			}
			if (!ours(server.labels, 'node')) {
				throw new AdapterError(`${server.name} wasn't created by Tramline, so it was left alone`);
			}
			if (rules.length) {
				await openPorts(api, server, rules);
				return;
			}
			const firewall = await ownPortsFirewall(api, String(server.id));
			if (!firewall) return;
			await applyFirewall(api, firewall.id, server, false);
			await deleteFirewall(api, firewall);
		}
	});
	return adapter;
}

export const hetzner = hetznerAdapter();
