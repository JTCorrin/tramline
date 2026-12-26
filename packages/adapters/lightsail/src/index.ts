import {
	AdapterError,
	defineAdapter,
	enrollScript,
	mapConcurrent,
	pollUntil,
	sanitizeMachineName,
	type Offer,
	type ProviderNode,
	type Region,
	cidr,
	portSources
} from '@tramline/adapter-sdk';
import { throwawaySshKey } from '@tramline/adapter-sdk/ssh';
import { z } from 'zod';
import { LightsailClient, LightsailError, type ClientOptions } from './client';
import { egressPerGb, hourlyPrice } from './pricing';
import { lightsailStorage } from './storage';

/**
 * AWS Lightsail: one instance per node, from the region's active Ubuntu
 * 24.04 blueprint, IPv4 only, in the region's first availability zone with
 * room. Lightsail's own API (JSON, `Lightsail_20161128.*`), not EC2's,
 * signed with the AWS adapter's SigV4 code.
 *
 * Instances carry the `tramline=node` tag; the adapter only ever lists,
 * deletes and changes tagged ones. Right after an instance runs, its
 * firewall is set to UDP 51820 and nothing else (Lightsail opens SSH, and
 * sometimes HTTP, by default), and its metadata service to IMDSv2 tokens
 * with a hop limit of 1, so a container on Docker's bridge network can't
 * read the user data with the join token. An edge node also gets TCP 80 and
 * 443, and a node whose services have public ports gets those. A create that
 * fails part-way deletes the instance.
 *
 * Lightsail installs an SSH key on every instance; Tramline gives it
 * `tramline-no-login`, a key it imports once per region and whose private
 * half it never keeps, so Lightsail's default key isn't installed and nobody
 * can sign in with a key Tramline holds. SSH is closed anyway.
 *
 * Lightsail runs launch scripts after a shell script of its own, so the user
 * data is the enrollment script as a shell script (`enrollScript`), not the
 * cloud-config in `spec.userData`, which would arrive as shell lines.
 *
 * Sizes are bundles with a public IPv4 address (the `_ipv6` ones are left
 * out: the mesh and edge nodes need IPv4), up to 16 vCPUs, priced by the
 * hour up to their monthly price, with the traffic they include. See
 * pricing.ts and docs/adapters/lightsail.md.
 */

export const TAG = 'tramline';
export const MESH_PORT = 51820;
/** The ports an edge node serves public domains on. */
export const EDGE_PORTS = [80, 443];
export const KEY_PAIR = 'tramline-no-login';
/** The region every account can call to list the others. */
const HOME_REGION = 'us-east-1';
const MAX_VCPUS = 16;
const ANYWHERE = ['0.0.0.0/0'];
/**
 * The IPv4 rules an instance's firewall holds. AWS counts source addresses,
 * so a port open to three takes three.
 * https://docs.aws.amazon.com/lightsail/latest/userguide/understanding-firewall-and-port-mappings-in-amazon-lightsail.html
 */
export const MAX_RULES = 60;
/** The instance's public IPv4 address, from its metadata service (IMDSv2). */
export const METADATA_ADDRESS =
	'curl -fsS --max-time 5 -H "X-aws-ec2-metadata-token: $(curl -fsS --max-time 5 -X PUT -H \'X-aws-ec2-metadata-token-ttl-seconds: 60\' http://169.254.169.254/latest/api/token)" http://169.254.169.254/latest/meta-data/public-ipv4';

const credentials = z.object({
	accessKeyId: z
		.string()
		.trim()
		.regex(/^(AKIA|ASIA)[A-Z0-9]{12,124}$/, 'An access key ID starts with AKIA')
		.meta({
			title: 'Access key ID',
			description: 'From IAM → Users → (the user) → Security credentials → Create access key'
		}),
	secretAccessKey: z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9/+=]{30,128}$/, 'Paste the whole secret access key')
		.meta({
			title: 'Secret access key',
			description: 'Shown once, when the key is created. Tramline keeps it encrypted.',
			secret: true
		})
});

export type LightsailCredentials = z.infer<typeof credentials>;

interface Tag {
	key: string;
	value?: string;
}

export interface PortInfo {
	fromPort: number;
	toPort: number;
	protocol: string;
	cidrs?: string[];
	ipv6Cidrs?: string[];
	cidrListAliases?: string[];
}

interface Instance {
	name: string;
	location?: { regionName?: string; availabilityZone?: string };
	state?: { name?: string };
	publicIpAddress?: string;
	tags?: Tag[];
	networking?: { ports?: PortInfo[] };
}

export interface Bundle {
	bundleId: string;
	name?: string;
	cpuCount?: number;
	ramSizeInGb?: number;
	diskSizeInGb?: number;
	transferPerMonthInGb?: number;
	price?: number;
	isActive?: boolean;
	supportedPlatforms?: string[];
	publicIpv4AddressCount?: number;
	supportedAppCategories?: string[];
}

interface Blueprint {
	blueprintId: string;
	name?: string;
	group?: string;
	type?: string;
	isActive?: boolean;
	platform?: string;
	version?: string;
}

interface Operation {
	status?: string;
	errorCode?: string;
	errorDetails?: string;
}

interface LightsailRegion {
	name: string;
	displayName?: string;
	availabilityZones?: { zoneName?: string; state?: string }[];
}

const ours = (tags: Tag[] | undefined, kind: string) =>
	tags?.some((t) => t.key === TAG && t.value === kind) ?? false;

/** UDP 51820 from anywhere: the only port a node has open, besides an edge node's. */
export const MESH_RULE: PortInfo = {
	fromPort: MESH_PORT,
	toPort: MESH_PORT,
	protocol: 'udp',
	cidrs: ANYWHERE
};
export const EDGE_RULES: PortInfo[] = EDGE_PORTS.map((port) => ({
	fromPort: port,
	toPort: port,
	protocol: 'tcp',
	cidrs: ANYWHERE
}));

/** Instance names: lowercase letters, digits and hyphens, starting with a letter, 2 to 63 characters. */
export function instanceName(node: string) {
	const name = sanitizeMachineName(node, { maxLength: 63, fallback: 'tramline-node' });
	return name.length < 2 ? `tl-${name}` : name;
}

/** Bundles worth offering: Linux, active, with a public IPv4 address, up to 16 vCPUs. */
export function toOffers(bundles: Bundle[], region: string): Offer[] {
	return bundles
		.filter(
			(b) =>
				b.isActive !== false &&
				(b.supportedPlatforms ?? []).includes('LINUX_UNIX') &&
				// IPv6-only bundles have no public IPv4 address; older answers lack the count
				(b.publicIpv4AddressCount ?? 1) > 0 &&
				!/_ipv6_/.test(b.bundleId) &&
				!(b.supportedAppCategories ?? []).length &&
				typeof b.cpuCount === 'number' &&
				b.cpuCount > 0 &&
				b.cpuCount <= MAX_VCPUS &&
				typeof b.ramSizeInGb === 'number' &&
				b.ramSizeInGb > 0
		)
		.map((b) => ({
			id: b.bundleId,
			region,
			name: b.name ? `${b.name} (${b.bundleId})` : b.bundleId,
			vcpus: b.cpuCount!,
			memoryMb: Math.round(b.ramSizeInGb! * 1024),
			diskGb: b.diskSizeInGb && b.diskSizeInGb > 0 ? Math.round(b.diskSizeInGb) : null,
			arch: 'amd64' as const,
			gpu: null,
			hourly: hourlyPrice(b.price),
			spotHourly: null,
			egressPerGb: egressPerGb(region),
			includedEgressGb:
				typeof b.transferPerMonthInGb === 'number' && b.transferPerMonthInGb >= 0
					? b.transferPerMonthInGb
					: null
		}))
		.sort(
			(a, b) =>
				a.vcpus - b.vcpus ||
				a.memoryMb - b.memoryMb ||
				(a.hourly ?? Infinity) - (b.hourly ?? Infinity) ||
				a.id.localeCompare(b.id)
		);
}

/**
 * The user data: Lightsail appends it to a shell script of its own (which
 * sets up its browser SSH), so it's a shell script that writes out the
 * enrollment script and runs it, as root. The shebang is a comment when
 * appended, and makes it a script when it isn't.
 */
export function launchScript(install: { url: string; token: string }) {
	const script = enrollScript({ ...install, publicAddress: METADATA_ADDRESS });
	return [
		'#!/bin/sh',
		'# Tramline: install Docker and enroll this machine',
		"cat > /run/tramline-enroll.sh <<'TRAMLINE_ENROLL'",
		script,
		'TRAMLINE_ENROLL',
		'chmod 700 /run/tramline-enroll.sh',
		'sh /run/tramline-enroll.sh',
		''
	].join('\n');
}

function status(instance: Instance): ProviderNode['status'] {
	switch (instance.state?.name) {
		case 'running':
			return 'running';
		case 'pending':
			return 'provisioning';
		case 'stopping':
		case 'stopped':
			return 'stopped';
		default:
			return 'unknown';
	}
}

const gone = (instance: Instance) =>
	instance.state?.name === 'terminated' || instance.state?.name === 'shutting-down';

const toNode = (instance: Instance, region: string): ProviderNode => ({
	id: `${region}/${instance.name}`,
	name: instance.name,
	region,
	status: status(instance),
	address: instance.publicIpAddress ?? null,
	instructions: null
});

/** `region/instance-name`, as `createNode` returns it. */
function splitId(id: string) {
	const match = id.match(/^([a-z]{2}(?:-[a-z]+)+-\d+)\/(\w[\w-]{0,253}\w)$/);
	if (!match) throw new AdapterError(`${id} isn't a Lightsail instance ID (region/name)`);
	return { region: match[1]!, name: match[2]! };
}

const notFound = (error: unknown) =>
	error instanceof LightsailError && error.code === 'NotFoundException';

/** Errors that mean this availability zone can't take the instance, but another might. */
const NEXT_ZONE = /capacity|not available in|unavailable in|isn['’]t available in/i;

/** Errors that mean a region isn't enabled for the account (or the user), so it has no instances. */
const REGION_OFF = new Set([
	'UnrecognizedClientException',
	'InvalidClientTokenId',
	'OptInRequired',
	'RegionSetupInProgressException',
	'AccessDeniedException',
	'NotAuthorized'
]);

const sameRule = (a: PortInfo, b: PortInfo) =>
	a.protocol === b.protocol &&
	a.fromPort === b.fromPort &&
	a.toPort === b.toPort &&
	(a.cidrs ?? []).includes('0.0.0.0/0');

const isEdgeRule = (rule: PortInfo) =>
	rule.protocol === 'tcp' && rule.fromPort === rule.toPort && EDGE_PORTS.includes(rule.fromPort);

/** A rule as Lightsail takes it, without what it adds when it lists one (`accessFrom`, …). */
const toPortInfo = (rule: PortInfo): PortInfo => ({
	fromPort: rule.fromPort,
	toPort: rule.toPort,
	protocol: rule.protocol,
	...(rule.cidrs?.length ? { cidrs: rule.cidrs } : {}),
	...(rule.ipv6Cidrs?.length ? { ipv6Cidrs: rule.ipv6Cidrs } : {}),
	...(rule.cidrListAliases?.length ? { cidrListAliases: rule.cidrListAliases } : {})
});

/** Rules as a string, whatever order Lightsail lists them in, one source each. */
const rulesKey = (rules: PortInfo[]) =>
	JSON.stringify(
		rules
			.flatMap((r) => {
				const sources = [
					...(r.cidrs ?? []).map((c) => (/^[\d./]+$/.test(c) ? cidr(c) : c)),
					...(r.ipv6Cidrs ?? []),
					...(r.cidrListAliases ?? [])
				];
				return (sources.length ? sources : ['?']).map((source) =>
					[r.protocol, r.fromPort, r.toPort, source].join()
				);
			})
			.sort()
	);

export function lightsailAdapter(options: ClientOptions = {}) {
	const client = (creds: LightsailCredentials) => new LightsailClient(creds, options);

	async function regions(api: LightsailClient, zones = false) {
		const { regions } = await api.call<{ regions?: LightsailRegion[] }>(
			HOME_REGION,
			'GetRegions',
			zones ? { includeAvailabilityZones: true } : {}
		);
		return regions ?? [];
	}

	async function regionList(api: LightsailClient): Promise<Region[]> {
		return (await regions(api))
			.map((r) => ({ id: r.name, name: r.displayName ? `${r.name} (${r.displayName})` : r.name }))
			.sort((a, b) => a.id.localeCompare(b.id));
	}

	async function find(api: LightsailClient, region: string, name: string) {
		try {
			const { instance } = await api.call<{ instance?: Instance }>(region, 'GetInstance', {
				instanceName: name
			});
			return instance && !gone(instance) ? instance : null;
		} catch (error) {
			if (notFound(error)) return null;
			throw error;
		}
	}

	/** A tagged instance, by ID; null when it's gone; throws for one Tramline didn't make. */
	async function oursById(api: LightsailClient, id: string) {
		const { region, name } = splitId(id);
		const instance = await find(api, region, name);
		if (instance && !ours(instance.tags, 'node')) {
			throw new AdapterError(`${name} wasn't created by Tramline, so it was left alone`);
		}
		return instance ? { region, instance } : null;
	}

	async function ubuntu(api: LightsailClient, region: string) {
		const blueprints = await api.all<Blueprint>(region, 'GetBlueprints', 'blueprints', {
			includeInactive: false
		});
		const found = blueprints
			.filter(
				(b) =>
					b.isActive !== false &&
					b.type === 'os' &&
					(b.platform ?? 'LINUX_UNIX') === 'LINUX_UNIX' &&
					(/^ubuntu_24_04/.test(b.blueprintId) ||
						(/ubuntu/i.test(`${b.group ?? ''} ${b.name ?? ''}`) &&
							(b.version ?? '').startsWith('24.04')))
			)
			// the plain one first, then the newest
			.sort((a, b) =>
				a.blueprintId === 'ubuntu_24_04'
					? -1
					: b.blueprintId === 'ubuntu_24_04'
						? 1
						: b.blueprintId.localeCompare(a.blueprintId)
			)[0];
		if (!found) throw new AdapterError(`Lightsail has no Ubuntu 24.04 blueprint in ${region}`);
		return found.blueprintId;
	}

	/**
	 * The region's key pair whose private half nobody has: imported once, and
	 * only used when it carries Tramline's tag.
	 */
	async function ensureKeyPair(api: LightsailClient, region: string, retry = true) {
		try {
			const { keyPair } = await api.call<{ keyPair?: { tags?: Tag[] } }>(region, 'GetKeyPair', {
				keyPairName: KEY_PAIR
			});
			if (!ours(keyPair?.tags, 'key')) {
				throw new AdapterError(
					`The key pair ${KEY_PAIR} in ${region} wasn't created by Tramline, so it was left alone. Delete or rename it, then try again.`
				);
			}
			return;
		} catch (error) {
			if (!notFound(error)) throw error;
		}
		try {
			// RSA: Lightsail imports ssh-rsa keys only
			await api.call(region, 'ImportKeyPair', {
				keyPairName: KEY_PAIR,
				publicKeyBase64: throwawaySshKey({ type: 'rsa', comment: KEY_PAIR })
			});
		} catch (error) {
			// another create imported it first
			if (retry && error instanceof LightsailError && /exist/i.test(error.message)) {
				return ensureKeyPair(api, region, false);
			}
			throw error;
		}
		await api.call(region, 'TagResource', {
			resourceName: KEY_PAIR,
			tags: [{ key: TAG, value: 'key' }]
		});
	}

	async function zones(api: LightsailClient, region: string) {
		const found = (await regions(api, true)).find((r) => r.name === region);
		if (!found) throw new AdapterError(`There is no Lightsail region called ${region}`);
		const names = (found.availabilityZones ?? [])
			.filter((z) => z.zoneName && (z.state ?? 'available') === 'available')
			.map((z) => z.zoneName!)
			.sort();
		if (!names.length)
			throw new AdapterError(`Lightsail has no availability zone open in ${region}`);
		return names;
	}

	/** Deletes an instance Tramline made, if it's there; never throws. */
	async function remove(api: LightsailClient, region: string, name: string) {
		try {
			const instance = await find(api, region, name);
			if (instance && ours(instance.tags, 'node')) {
				await api.call(region, 'DeleteInstance', { instanceName: name });
			}
		} catch {
			// best effort: listNodes still shows it as a leftover
		}
	}

	/** Waits for a new instance to run with its public address. */
	function running(api: LightsailClient, region: string, name: string) {
		return pollUntil(
			async () => {
				let instance: Instance | undefined;
				try {
					({ instance } = await api.call<{ instance?: Instance }>(region, 'GetInstance', {
						instanceName: name
					}));
				} catch (error) {
					// a new instance can take a moment to be found
					if (notFound(error)) return null;
					throw error;
				}
				if (!instance || instance.state?.name === 'pending') return null;
				if (instance.state?.name !== 'running') {
					throw new AdapterError(
						`Lightsail’s new instance ${name} is ${instance.state?.name ?? 'in an unknown state'}, not running`
					);
				}
				return instance.publicIpAddress ? instance : null;
			},
			{
				pollMs: options.pollMs ?? 5_000,
				timeoutMs: options.readyTimeoutMs ?? 5 * 60_000,
				timeoutMessage: `Lightsail’s new instance ${name} didn’t start within 5 minutes, so it was deleted`,
				isTransient: (error) => error instanceof LightsailError && error.status >= 500
			}
		);
	}

	const adapter = defineAdapter({
		meta: {
			id: 'lightsail',
			name: 'AWS Lightsail',
			icon: 'cloud',
			description: 'Lightsail instances in your AWS account, at a fixed monthly price'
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
			// a bundle's disk can't grow in place; a bigger one means a new instance from a snapshot
			diskResize: false,
			restart: true
		},

		storage: lightsailStorage({
			client,
			regions: regionList,
			fetch: options.fetch,
			now: options.now
		}),

		async validate(creds) {
			const api = client(creds);
			await regions(api);
			// listing instances is the permission everything else starts from
			await api.call(HOME_REGION, 'GetInstances', {});
		},

		async listRegions(creds): Promise<Region[]> {
			return regionList(client(creds));
		},

		async listOffers(creds, region): Promise<Offer[]> {
			const api = client(creds);
			if (!(await regions(api)).some((r) => r.name === region)) {
				throw new AdapterError(`There is no Lightsail region called ${region}`);
			}
			const bundles = await api.all<Bundle>(region, 'GetBundles', 'bundles', {
				includeInactive: false
			});
			return toOffers(bundles, region);
		},

		async createNode(creds, spec) {
			const api = client(creds);
			const region = spec.region;
			const name = instanceName(spec.name);
			if (/_ipv6_/.test(spec.offer)) {
				throw new AdapterError(
					`${spec.offer} has no public IPv4 address, which the mesh needs. Pick another size.`
				);
			}
			if (await find(api, region, name)) {
				throw new AdapterError(`${region} already has a Lightsail instance called ${name}`);
			}
			const blueprintId = await ubuntu(api, region);
			const candidates = await zones(api, region);
			await ensureKeyPair(api, region);
			const userData = launchScript(spec.install);

			let lastError: string | null = null;
			for (const zone of candidates) {
				let operations: Operation[] | undefined;
				try {
					({ operations } = await api.call<{ operations?: Operation[] }>(
						region,
						'CreateInstances',
						{
							instanceNames: [name],
							availabilityZone: zone,
							blueprintId,
							bundleId: spec.offer,
							userData,
							keyPairName: KEY_PAIR,
							// the mesh and public domains use IPv4
							ipAddressType: 'ipv4',
							tags: [{ key: TAG, value: 'node' }]
						}
					));
				} catch (error) {
					await remove(api, region, name);
					if (error instanceof LightsailError && NEXT_ZONE.test(error.message)) {
						lastError = error.message.replace(/^Lightsail: /, '');
						continue;
					}
					throw error;
				}
				const failed = operations?.find((o) => o.status === 'Failed');
				if (failed) {
					await remove(api, region, name);
					const why = failed.errorDetails ?? failed.errorCode ?? 'the operation failed';
					if (NEXT_ZONE.test(why)) {
						lastError = why;
						continue;
					}
					throw new AdapterError(`Lightsail couldn’t create ${name}: ${why}`);
				}

				try {
					const instance = await running(api, region, name);
					// only the mesh port: this closes SSH (and HTTP) that Lightsail opens by default
					await api.call(region, 'PutInstancePublicPorts', {
						instanceName: name,
						portInfos: [MESH_RULE]
					});
					// tokens only, and not one hop further than the host: containers can't reach it
					await api.call(region, 'UpdateInstanceMetadataOptions', {
						instanceName: name,
						httpEndpoint: 'enabled',
						httpTokens: 'required',
						httpPutResponseHopLimit: 1
					});
					return toNode(instance, region);
				} catch (error) {
					// nothing half-made is left behind, or billed
					await remove(api, region, name);
					throw error;
				}
			}
			throw new AdapterError(
				`No availability zone in ${region} can run a ${spec.offer} right now (${lastError}). Try another size or region.`
			);
		},

		async getNode(creds, id) {
			const { region, name } = splitId(id);
			const instance = await find(client(creds), region, name);
			return instance && ours(instance.tags, 'node') ? toNode(instance, region) : null;
		},

		async listNodes(creds) {
			const api = client(creds);
			const names = (await regions(api)).map((r) => r.name);
			let firstError: unknown = null;
			const perRegion = await mapConcurrent(names, 5, async (region) => {
				try {
					const instances = await api.all<Instance>(region, 'GetInstances', 'instances');
					return instances
						.filter((i) => ours(i.tags, 'node') && !gone(i))
						.map((i) => toNode(i, region));
				} catch (error) {
					// a region the account (or the key) can't use has nothing of Tramline's in it
					if (error instanceof LightsailError && error.code && REGION_OFF.has(error.code)) {
						firstError ??= error;
						return null;
					}
					throw error;
				}
			});
			if (perRegion.every((list) => list === null) && firstError) throw firstError;
			return perRegion.flatMap((list) => list ?? []).sort((a, b) => a.id.localeCompare(b.id));
		},

		async destroyNode(creds, id) {
			const api = client(creds);
			const found = await oursById(api, id);
			if (!found) return;
			try {
				await api.call(found.region, 'DeleteInstance', { instanceName: found.instance.name });
			} catch (error) {
				if (notFound(error)) return;
				throw error;
			}
		},

		// a stopped instance is started rather than rebooted
		// https://docs.aws.amazon.com/lightsail/2016-11-28/api-reference/API_RebootInstance.html
		// https://docs.aws.amazon.com/lightsail/2016-11-28/api-reference/API_StartInstance.html
		async restart(creds, id) {
			const api = client(creds);
			const found = await oursById(api, id);
			if (!found) throw new AdapterError(`There is no Lightsail instance ${id}`);
			const stopped = ['stopped', 'stopping'].includes(found.instance.state?.name ?? '');
			await api.call(found.region, stopped ? 'StartInstance' : 'RebootInstance', {
				instanceName: found.instance.name
			});
		},

		async setEdge(creds, id, open) {
			const api = client(creds);
			const found = await oursById(api, id);
			if (!found) {
				// a machine that's gone has nothing open
				if (open) throw new AdapterError(`There is no Lightsail instance ${id}`);
				return;
			}
			const { region, instance } = found;
			const ports = instance.networking?.ports ?? [];
			// one port a call, and only those that need it, so rules a person added stay
			for (const rule of EDGE_RULES) {
				const isOpen = ports.some((p) => sameRule(p, rule));
				if (isOpen === open) continue;
				await api.call(region, open ? 'OpenInstancePublicPorts' : 'CloseInstancePublicPorts', {
					instanceName: instance.name,
					portInfo: rule
				});
			}
		},

		// An instance has one firewall, and this call replaces its whole list at once: what isn't in
		// it closes, and a port that stays never does. So the rest is read first and sent along.
		// Rules have no owner, but the port tells: TCP 80 and 443 are never public ports, so they're
		// setEdge's, and every other TCP rule is taken for a public port an earlier call opened. A
		// port left open because it might be someone's own would be worse than one closed.
		// https://docs.aws.amazon.com/lightsail/2016-11-28/api-reference/API_PutInstancePublicPorts.html
		async setPorts(creds, id, ports) {
			const api = client(creds);
			const wanted: PortInfo[] = portSources(ports).map(({ port, sources }) => ({
				fromPort: port,
				toPort: port,
				protocol: 'tcp',
				cidrs: sources
			}));
			const edge = wanted.find(isEdgeRule);
			if (edge) {
				throw new AdapterError(
					`TCP ${edge.fromPort} is for edge nodes, so it can't be a public port`
				);
			}
			const found = await oursById(api, id);
			if (!found) {
				// a machine that's gone has nothing open
				if (wanted.length) throw new AdapterError(`There is no Lightsail instance ${id}`);
				return;
			}
			const { region, instance } = found;
			const now = (instance.networking?.ports ?? []).map(toPortInfo);
			// UDP and ICMP are the mesh's or a person's; "all" protocols would leave every port open
			const kept = now.filter((r) => isEdgeRule(r) || !['tcp', 'all'].includes(r.protocol));
			const mesh = kept.some((r) => r.protocol === 'udp' && r.fromPort === MESH_PORT);
			const portInfos = [...(mesh ? [] : [MESH_RULE]), ...kept, ...wanted];
			if (rulesKey(portInfos) === rulesKey(now)) return;
			const count = portInfos.reduce((sum, r) => sum + (r.cidrs?.length ?? 0), 0);
			if (count > MAX_RULES) {
				throw new AdapterError(
					`Lightsail allows ${MAX_RULES} addresses in an instance's firewall, counted for each port, and ${instance.name} needs ${count}. Combine some into ranges, or open fewer ports on it.`
				);
			}
			const { operation } = await api.call<{ operation?: Operation }>(
				region,
				'PutInstancePublicPorts',
				{ instanceName: instance.name, portInfos }
			);
			if (operation?.status === 'Failed') {
				const why = operation.errorDetails ?? operation.errorCode ?? 'the operation failed';
				throw new AdapterError(`Lightsail couldn’t change ${instance.name}’s ports: ${why}`);
			}
		}
	});
	return adapter;
}

export const lightsail = lightsailAdapter();
