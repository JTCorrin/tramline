import { conformance, HOURS_PER_MONTH, type NodeSpec } from '@tramline/adapter-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { API, PER_PAGE } from './client';
import {
	digitalOceanAdapter,
	dropletName,
	MAX_RULES,
	METADATA_ADDRESS,
	throwawaySshKey,
	type DigitalOceanCredentials
} from './index';

/**
 * A fake DigitalOcean API: enough of regions, sizes, Droplets, actions,
 * tags, firewalls and SSH keys. Lists come three to a page, so paging is
 * exercised, and a Droplet's create action reports "in-progress" once before
 * it finishes, when the Droplet gets its public IPv4. Firewalls come back the
 * way DigitalOcean writes them: ICMP rules with ports "0", and empty lists
 * for the targets that weren't given. A new or changed one is "waiting"
 * until it's been asked for twice, and only then lets its ports in.
 */

const TOKEN = `dop_v1_${'a'.repeat(64)}`;
const PAGE = 3;

const creds = (overrides: Partial<DigitalOceanCredentials> = {}): DigitalOceanCredentials => ({
	token: TOKEN,
	image: 'ubuntu-24-04-x64',
	...overrides
});

interface FakeDroplet {
	id: number;
	name: string;
	status: string;
	tags: string[];
	region: { slug: string; name: string };
	size_slug: string;
	image: { slug: string };
	networks: { v4: { ip_address: string; type: string }[]; v6: unknown[] };
	body?: Record<string, unknown>;
}
type Target = Record<string, unknown[]>;
interface FakeRule {
	protocol: string;
	ports?: string;
	sources?: Target;
	destinations?: Target;
}
interface FakeFirewall {
	id: string;
	name: string;
	status: string;
	droplet_ids: number[];
	tags: string[];
	inbound_rules: FakeRule[];
	outbound_rules: FakeRule[];
	/** What it really lets in, once DigitalOcean has put it on its Droplets. */
	live?: FakeRule[];
	polls?: number;
}
interface FakeKey {
	id: number;
	name: string;
	public_key: string;
	fingerprint: string;
}

let droplets: Map<number, FakeDroplet>;
let firewalls: Map<string, FakeFirewall>;
let keys: Map<number, FakeKey>;
let tags: Set<string>;
let actions: Map<number, { polls: number; errored: boolean; done?: () => void }>;
let requests: string[];
/** Droplet actions asked for: `<id> <type>`. */
let dropletActions: string[];
let readOnly: boolean;
let failing: Set<string>;
/** Methods and paths, up to an ID, this token has no scope for. */
let unscoped: Set<string>;
/** How the next firewall change ends. */
let firewallEnds: 'succeeded' | 'failed' | 'waiting';
let unavailable: Set<string>;
let seq: number;

const REGIONS = [
	{ slug: 'nyc3', name: 'New York 3', available: true },
	{ slug: 'ams3', name: 'Amsterdam 3', available: true },
	{ slug: 'fra1', name: 'Frankfurt 1', available: true },
	{ slug: 'sfo1', name: 'San Francisco 1', available: false },
	{ slug: 'lon1', name: 'London 1', available: true, features: ['backups', 'ipv6'] },
	{ slug: 'sgp1', name: 'Singapore 1', available: true }
].map((r) => ({
	features: ['backups', 'ipv6', 'metadata', 'install_agent', 'storage'],
	sizes: [] as string[],
	...r
}));

const size = (
	slug: string,
	vcpus: number,
	memory: number,
	disk: number,
	transfer: number,
	monthly: number,
	hourly: number,
	regions = ['nyc3', 'ams3', 'fra1'],
	extra: Record<string, unknown> = {}
) => ({
	slug,
	memory,
	vcpus,
	disk,
	transfer,
	price_monthly: monthly,
	price_hourly: hourly,
	regions,
	available: true,
	description: 'Basic',
	disk_info: [{ type: 'local', size: { amount: disk, unit: 'gib' } }],
	...extra
});

const SIZES = [
	size('s-2vcpu-4gb', 2, 4096, 80, 4, 24, 0.03571),
	size('s-1vcpu-512mb-10gb', 1, 512, 10, 0.5, 4, 0.00595),
	size('s-1vcpu-1gb', 1, 1024, 25, 1, 6, 0.00893),
	// too big
	size('c-32', 32, 65536, 400, 7, 1008, 1.5),
	// a GPU Droplet
	size('gpu-4000adax1-20gb', 8, 32768, 500, 10, 565.44, 0.76, ['nyc3', 'ams3'], {
		description: 'GPU',
		gpu_info: { count: 1, model: 'nvidia_rtx_4000_ada', vram: { amount: 20, unit: 'gib' } }
	}),
	// can't be created any more
	size('s-1vcpu-2gb', 1, 2048, 50, 2, 12, 0.01786, ['nyc3'], { available: false }),
	// sold elsewhere only
	size('s-4vcpu-8gb', 4, 8192, 160, 5, 48, 0.07143, ['sgp1']),
	// no monthly cap: the hourly price is the lower one
	size('s5-2vcpu-4gb-30gb', 2, 4096, 30, 4, 26.28, 0.035),
	// a size that isn't x86 (DigitalOcean has none today)
	size('s-2vcpu-4gb-arm', 2, 4096, 80, 4, 20, 0.03, ['nyc3'], { description: 'Arm' }),
	size('m-2vcpu-16gb', 2, 16384, 50, 4, 84, 0.125)
];

function reset() {
	droplets = new Map();
	firewalls = new Map();
	keys = new Map();
	tags = new Set(['env:prod']);
	actions = new Map();
	requests = [];
	dropletActions = [];
	readOnly = false;
	failing = new Set();
	unscoped = new Set();
	firewallEnds = 'succeeded';
	unavailable = new Set();
	seq = 1000;
	// someone else's Droplet in the same account
	droplets.set(1, {
		id: 1,
		name: 'theirs',
		status: 'active',
		tags: ['env:prod'],
		region: { slug: 'nyc3', name: 'New York 3' },
		size_slug: 's-1vcpu-1gb',
		image: { slug: 'ubuntu-24-04-x64' },
		networks: { v4: [{ ip_address: '203.0.113.9', type: 'public' }], v6: [] }
	});
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const apiError = (status: number, id: string, message: string) =>
	json({ id, message, request_id: 'req' }, status);
const empty = () => new Response(null, { status: 204 });

/** A size DigitalOcean has no room for just now. */
let noRoomFor: string | null = null;

function action(type: string, done?: () => void, errored = false) {
	const id = ++seq;
	actions.set(id, { polls: 0, errored, done });
	return { id, rel: type, href: `${API}actions/${id}` };
}

function page<T>(url: URL, key: string, all: T[]) {
	const number = Number(url.searchParams.get('page') ?? 1);
	expect(url.searchParams.get('per_page')).toBe(String(PER_PAGE));
	const items = all.slice((number - 1) * PAGE, number * PAGE);
	const pages: Record<string, string> = {};
	const last = Math.max(1, Math.ceil(all.length / PAGE));
	if (number < last) {
		pages.next = `${url.origin}${url.pathname}?page=${number + 1}&per_page=${PER_PAGE}`;
		pages.last = `${url.origin}${url.pathname}?page=${last}&per_page=${PER_PAGE}`;
	}
	return json({ [key]: items, links: { pages }, meta: { total: all.length } });
}

/** A rule as DigitalOcean writes it back. */
function written(rule: FakeRule, target: 'sources' | 'destinations'): FakeRule {
	return {
		...rule,
		ports: rule.protocol === 'icmp' ? '0' : rule.ports,
		[target]: {
			addresses: [],
			droplet_ids: [],
			load_balancer_uids: [],
			kubernetes_ids: [],
			tags: [],
			...rule[target]
		}
	};
}

/** A firewall's body, as a create or an update leaves it: what's left out is reset. */
const firewallFrom = (id: string, body: Partial<FakeFirewall>): FakeFirewall => ({
	id,
	name: body.name!,
	status: 'waiting',
	droplet_ids: body.droplet_ids ?? [],
	tags: body.tags ?? [],
	inbound_rules: (body.inbound_rules ?? []).map((r) => written(r, 'sources')),
	outbound_rules: (body.outbound_rules ?? []).map((r) => written(r, 'destinations')),
	polls: 0
});
const firewallJson = ({ live: _live, polls: _polls, ...firewall }: FakeFirewall) => firewall;

async function handle(url: URL, init: RequestInit): Promise<Response> {
	const method = init.method ?? 'GET';
	expect(url.href.startsWith(API)).toBe(true);
	const path = url.pathname.replace(/^\/v2\//, '');
	requests.push(`${method} ${path}`);
	if (new Headers(init.headers).get('authorization') !== `Bearer ${TOKEN}`) {
		return apiError(401, 'unauthorized', 'Unable to authenticate you');
	}
	if (readOnly && method !== 'GET') {
		return apiError(403, 'forbidden', 'You do not have access for the attempted action.');
	}
	if (unscoped.has(`${method} ${path.split('/')[0]}`) && !path.endsWith('/droplets')) {
		return apiError(403, 'forbidden', 'You are missing the required permission');
	}
	const body = init.body ? JSON.parse(String(init.body)) : null;
	let m: RegExpMatchArray | null;

	if (path === 'regions') return page(url, 'regions', REGIONS);
	if (path === 'sizes') return page(url, 'sizes', SIZES);
	if ((m = path.match(/^actions\/(\d+)$/))) {
		const id = Number(m[1]);
		const found = actions.get(id)!;
		found.polls++;
		if (found.polls < 2) return json({ action: { id, status: 'in-progress' } });
		found.done?.();
		found.done = undefined;
		return json({ action: { id, status: found.errored ? 'errored' : 'completed' } });
	}

	if ((m = path.match(/^tags\/([\w:-]+)$/))) {
		if (!tags.has(m[1]!)) return apiError(404, 'not_found', 'tag not found');
		return json({ tag: { name: m[1], resources: {} } });
	}
	if (path === 'tags') {
		tags.add(body.name);
		return json({ tag: { name: body.name, resources: {} } }, 201);
	}

	if (path === 'account/keys') {
		if (method === 'GET') return page(url, 'ssh_keys', [...keys.values()]);
		if ([...keys.values()].some((k) => k.public_key === body.public_key)) {
			return apiError(422, 'unprocessable_entity', 'SSH Key is already in use on your account');
		}
		const key = { id: ++seq, fingerprint: `fp:${seq}`, ...body };
		keys.set(key.id, key);
		return json({ ssh_key: key }, 201);
	}

	if (path === 'firewalls') {
		if (method === 'GET') {
			return page(url, 'firewalls', [...firewalls.values()].map(firewallJson));
		}
		for (const tag of body.tags ?? []) {
			if (!tags.has(tag)) return apiError(422, 'unprocessable_entity', `tag ${tag} not found`);
		}
		const firewall = firewallFrom(`fw-${++seq}`, body);
		firewalls.set(firewall.id, firewall);
		return json({ firewall: firewallJson(firewall) }, 202);
	}
	if ((m = path.match(/^firewalls\/([\w-]+)$/))) {
		const firewall = firewalls.get(m[1]!);
		if (!firewall) return apiError(404, 'not_found', 'firewall not found');
		if (method === 'GET') {
			if (firewall.status === 'waiting' && ++firewall.polls! > 1) {
				firewall.status = firewallEnds;
				if (firewallEnds === 'succeeded') firewall.live = firewall.inbound_rules;
			}
			return json({ firewall: firewallJson(firewall) });
		}
		if (method === 'DELETE') {
			firewalls.delete(firewall.id);
			return empty();
		}
		expect(method).toBe('PUT');
		firewalls.set(firewall.id, {
			...firewallFrom(firewall.id, body),
			live: firewall.live
		});
		return json({ firewall: firewallJson(firewalls.get(firewall.id)!) });
	}
	if ((m = path.match(/^firewalls\/([\w-]+)\/(droplets|tags)$/))) {
		const firewall = firewalls.get(m[1]!);
		if (!firewall) return apiError(404, 'not_found', 'firewall not found');
		if (m[2] === 'tags') {
			firewall.tags = [...new Set([...firewall.tags, ...body.tags])];
			return empty();
		}
		for (const id of body.droplet_ids) {
			if (!droplets.has(id)) return apiError(404, 'not_found', 'droplet not found');
		}
		firewall.droplet_ids =
			method === 'POST'
				? [...new Set([...firewall.droplet_ids, ...body.droplet_ids])]
				: firewall.droplet_ids.filter((id) => !body.droplet_ids.includes(id));
		return empty();
	}

	if (path === 'droplets' && method === 'GET') {
		const name = url.searchParams.get('name');
		const tag = url.searchParams.get('tag_name');
		expect(name !== null && tag !== null).toBe(false);
		const all = [...droplets.values()].filter(
			(d) =>
				(name === null || d.name.toLowerCase() === name.toLowerCase()) &&
				(tag === null || d.tags.includes(tag))
		);
		if (name !== null) {
			expect(url.searchParams.get('page')).toBeNull();
			return json({ droplets: all, links: {}, meta: { total: all.length } });
		}
		return page(url, 'droplets', all);
	}
	if (path === 'droplets') {
		expect(body.user_data.length).toBeLessThan(64 * 1024);
		const region = REGIONS.find((r) => r.slug === body.region);
		const found = SIZES.find((s) => s.slug === body.size);
		if (!region || !found || unavailable.has(body.size)) {
			return apiError(422, 'unprocessable_entity', 'Size is not available in this region.');
		}
		for (const id of body.ssh_keys) {
			if (!keys.has(id)) return apiError(422, 'unprocessable_entity', 'invalid ssh key');
		}
		const id = ++seq;
		const droplet: FakeDroplet = {
			id,
			name: body.name,
			status: 'new',
			tags: body.tags ?? [],
			region: { slug: region.slug, name: region.name },
			size_slug: body.size,
			image: { slug: body.image },
			networks: { v4: [], v6: [] },
			body
		};
		for (const tag of droplet.tags) tags.add(tag);
		droplets.set(id, droplet);
		const errored = failing.has(body.size);
		return json(
			{
				droplet,
				links: {
					actions: [
						action(
							'create',
							() => {
								droplet.status = errored ? 'off' : 'active';
								droplet.networks.v4 = [
									{ ip_address: `10.10.0.${id % 250}`, type: 'private' },
									{ ip_address: `198.51.100.${id % 250}`, type: 'public' }
								];
							},
							errored
						)
					]
				}
			},
			202
		);
	}
	if ((m = path.match(/^droplets\/(\d+)\/actions$/)) && method === 'POST') {
		const droplet = droplets.get(Number(m[1]));
		if (!droplet)
			return apiError(404, 'not_found', 'The resource you were accessing could not be found.');
		if (body.type === 'resize') {
			if (droplet.status !== 'off') {
				return apiError(422, 'unprocessable_entity', 'Droplet must be powered off');
			}
			expect(body.disk).toBe(false);
			dropletActions.push(`${droplet.id} resize ${body.size}`);
			if (body.size === noRoomFor) return json({ action: action('resize', undefined, true) }, 201);
			return json({ action: action('resize', () => (droplet.size_slug = body.size)) }, 201);
		}
		dropletActions.push(`${droplet.id} ${body.type}`);
		const off = body.type === 'shutdown' || body.type === 'power_off';
		return json(
			{ action: action(body.type, () => (droplet.status = off ? 'off' : 'active')) },
			201
		);
	}
	if ((m = path.match(/^droplets\/(\d+)$/))) {
		const droplet = droplets.get(Number(m[1]));
		if (!droplet)
			return apiError(404, 'not_found', 'The resource you were accessing could not be found.');
		if (method === 'GET') return json({ droplet });
		if (method === 'DELETE') {
			droplets.delete(droplet.id);
			for (const firewall of firewalls.values()) {
				firewall.droplet_ids = firewall.droplet_ids.filter((d) => d !== droplet.id);
			}
			return empty();
		}
	}
	return apiError(405, 'method_not_allowed', `unexpected ${method} ${path}`);
}

const fetcher = (async (input: string | URL, init: RequestInit = {}) =>
	handle(new URL(String(input)), init)) as typeof fetch;

const adapter = digitalOceanAdapter({ fetch: fetcher, pollMs: 1 });

const spec = (overrides: Partial<NodeSpec> = {}): NodeSpec => ({
	name: 'do-node',
	region: 'nyc3',
	offer: 's-1vcpu-1gb',
	install: {
		url: 'https://tramline.example.com',
		token: 'tljoin_abc',
		command: 'curl … | sudo sh'
	},
	userData: '#cloud-config',
	seedUrl: 'https://tramline.example.com/api/agent/v1/seed/x/',
	...overrides
});

const firewall = (name: string) => [...firewalls.values()].find((f) => f.name === name);
const writes = (from: number) => requests.slice(from).filter((r) => !r.startsWith('GET'));
/** What a Droplet lets in through its own ports firewalls: `25 0.0.0.0/0`. */
const open = (id: string) =>
	[...firewalls.values()]
		.filter((f) => f.name.startsWith('tramline-ports') && f.droplet_ids.includes(Number(id)))
		.flatMap((f) => f.live ?? [])
		.map((r) => `${r.ports} ${r.sources!.addresses!.join(' ')}`);
const mail = { port: 25, allow: ['0.0.0.0/0'] };
const admin = { port: 9443, allow: ['203.0.113.7', '198.51.100.0/24'] };
const anywhere = { addresses: ['0.0.0.0/0', '::/0'] };

beforeEach(reset);

describe('DigitalOcean adapter', () => {
	it('passes the conformance suite', async () => {
		const steps = await conformance(adapter, {
			credentials: creds(),
			invalidCredentials: creds({ token: 'wrong' }),
			region: 'nyc3',
			offer: 's-1vcpu-1gb',
			pollMs: 1
		});
		expect(steps).toContain('setEdge');
		expect(steps).toContain('setPorts');
		expect(steps).toContain('no orphans');
		// only someone else's Droplet, the firewalls and the SSH key are left
		expect([...droplets.keys()]).toEqual([1]);
		expect([...firewalls.values()].map((f) => f.name).sort()).toEqual([
			'tramline-edge',
			'tramline-mesh'
		]);
		expect(firewall('tramline-edge')!.droplet_ids).toEqual([]);
		expect([...keys.values()].map((k) => k.name)).toEqual(['tramline-no-login']);
	});

	it('checks the token is there, and fills in the image', () => {
		const schema = adapter.credentials;
		expect(schema.safeParse(creds({ token: '  ' })).success).toBe(false);
		expect(schema.safeParse(creds({ token: 'two words' })).success).toBe(false);
		expect(schema.safeParse(creds({ image: 'Ubuntu 24.04' })).success).toBe(false);
		expect(schema.parse({ token: ` ${TOKEN} ` })).toEqual({
			token: TOKEN,
			image: 'ubuntu-24-04-x64'
		});
	});

	it('explains a wrong token and a firewall name that is taken', async () => {
		await expect(adapter.validate(creds({ token: 'nope' }))).rejects.toThrow(
			/rejected the API token/
		);
		await adapter.validate(creds());
		firewalls.set('fw-x', {
			id: 'fw-x',
			name: 'tramline-mesh',
			status: 'succeeded',
			droplet_ids: [],
			tags: [],
			inbound_rules: [{ protocol: 'tcp', ports: '22', sources: anywhere }],
			outbound_rules: []
		});
		await expect(adapter.validate(creds())).rejects.toThrow(/that Tramline didn't create/);
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/firewall tramline-mesh wasn't created by Tramline/
		);
		expect([...droplets.keys()]).toEqual([1]);
	});

	it('lists available regions with a metadata service, over every page', async () => {
		expect(await adapter.listRegions(creds())).toEqual([
			{ id: 'ams3', name: 'ams3 (Amsterdam 3)' },
			{ id: 'fra1', name: 'fra1 (Frankfurt 1)' },
			{ id: 'nyc3', name: 'nyc3 (New York 3)' },
			{ id: 'sgp1', name: 'sgp1 (Singapore 1)' }
		]);
		expect(requests.filter((r) => r === 'GET regions')).toHaveLength(2);
	});

	it('offers the region’s x86 sizes up to 16 vCPUs, priced at the monthly cap, with included transfer', async () => {
		const offers = await adapter.listOffers(creds(), 'nyc3');
		// sizes span four pages
		expect(requests.filter((r) => r === 'GET sizes')).toHaveLength(4);
		expect(offers.map((o) => o.id)).toEqual([
			's-1vcpu-512mb-10gb',
			's-1vcpu-1gb',
			's-2vcpu-4gb',
			's5-2vcpu-4gb-30gb',
			'm-2vcpu-16gb'
		]);
		expect(offers.find((o) => o.id === 's-1vcpu-1gb')).toEqual({
			id: 's-1vcpu-1gb',
			region: 'nyc3',
			name: 's-1vcpu-1gb',
			vcpus: 1,
			memoryMb: 1024,
			diskGb: 25,
			arch: 'amd64',
			gpu: null,
			// $6 a month is less than $0.00893 an hour for 730 hours
			hourly: 6 / HOURS_PER_MONTH,
			spotHourly: null,
			egressPerGb: 0.01,
			// 1 TB
			includedEgressGb: 1000
		});
		expect(offers[0]).toMatchObject({ memoryMb: 512, includedEgressGb: 500, diskGb: 10 });
		// a size with no monthly cap costs its hourly price
		expect(offers.find((o) => o.id === 's5-2vcpu-4gb-30gb')!.hourly).toBe(0.035);

		// a region only gets the sizes sold there
		expect((await adapter.listOffers(creds(), 'sgp1')).map((o) => o.id)).toEqual(['s-4vcpu-8gb']);
		await expect(adapter.listOffers(creds(), 'moon')).rejects.toThrow(/no region called moon/);
		await expect(adapter.listOffers(creds(), 'sfo1')).rejects.toThrow(/no region called sfo1/);
	});

	it('creates a tagged Droplet behind the mesh firewall, with no password, and reads its address', async () => {
		const node = await adapter.createNode(creds(), spec());
		const droplet = [...droplets.values()].find((d) => d.name === 'do-node')!;
		expect(node).toEqual({
			id: String(droplet.id),
			name: 'do-node',
			region: 'nyc3',
			status: 'provisioning',
			address: `198.51.100.${droplet.id % 250}`,
			instructions: null
		});

		const [key] = [...keys.values()];
		const body = droplet.body as Record<string, unknown> & { user_data: string };
		expect(body).toMatchObject({
			name: 'do-node',
			region: 'nyc3',
			size: 's-1vcpu-1gb',
			image: 'ubuntu-24-04-x64',
			ssh_keys: [key!.id],
			tags: ['tramline'],
			public_networking: true,
			ipv6: false,
			monitoring: false,
			with_droplet_agent: false
		});
		expect(body.user_data).toMatch(/^#cloud-config/);
		expect(body.user_data).toContain("--token 'tljoin_abc'");
		expect(body.user_data).toContain(`ADDRESS=$(${METADATA_ADDRESS} || true)`);

		// the throwaway key: Tramline's name and comment, and no private half kept
		expect(key!.name).toBe('tramline-no-login');
		expect(key!.public_key).toMatch(
			/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+=* tramline-no-login$/
		);
		expect(Buffer.from(key!.public_key.split(' ')[1]!, 'base64')).toHaveLength(51);
		expect(throwawaySshKey()).not.toBe(throwawaySshKey());

		// the mesh firewall applies to the tag, which it made first
		const mesh = firewall('tramline-mesh')!;
		expect(mesh.tags).toEqual(['tramline']);
		expect(mesh.droplet_ids).toEqual([]);
		expect(mesh.inbound_rules).toEqual([
			expect.objectContaining({
				protocol: 'udp',
				ports: '51820',
				sources: expect.objectContaining(anywhere)
			})
		]);
		expect(mesh.outbound_rules.map((r) => `${r.protocol}/${r.ports}`)).toEqual([
			'tcp/0',
			'udp/0',
			'icmp/0'
		]);
		expect(requests.indexOf('POST tags')).toBeLessThan(requests.indexOf('POST firewalls'));

		expect(await adapter.getNode(creds(), node.id)).toMatchObject({
			status: 'running',
			region: 'nyc3',
			address: node.address
		});

		// the next Droplet reuses the tag, the firewall and the key
		const before = requests.length;
		await adapter.createNode(creds(), spec({ name: 'second', region: 'ams3' }));
		expect(writes(before)).toEqual(['POST droplets']);
	});

	it('puts the tag back on its own mesh firewall, and uses the one another create made', async () => {
		await adapter.createNode(creds(), spec());
		const mesh = firewall('tramline-mesh')!;
		mesh.tags = [];
		await adapter.createNode(creds(), spec({ name: 'b' }));
		expect(mesh.tags).toEqual(['tramline']);
		expect([...firewalls.values()].filter((f) => f.name === 'tramline-mesh')).toHaveLength(1);
	});

	it('removes the Droplet when DigitalOcean can’t create it', async () => {
		failing.add('s-1vcpu-1gb');
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/couldn’t create the Droplet do-node/
		);
		expect([...droplets.keys()]).toEqual([1]);

		unavailable.add('s-2vcpu-4gb');
		await expect(adapter.createNode(creds(), spec({ offer: 's-2vcpu-4gb' }))).rejects.toThrow(
			/isn’t available in this region right now.*Try another size or region/
		);
		expect([...droplets.keys()]).toEqual([1]);

		await expect(adapter.createNode(creds(), spec({ offer: 's-99' }))).rejects.toThrow(
			/no size called s-99/
		);
		await expect(
			adapter.createNode(creds(), spec({ offer: 'gpu-4000adax1-20gb' }))
		).rejects.toThrow(/no size called gpu-4000adax1-20gb/);
	});

	it('removes the Droplet when its create takes too long', async () => {
		const slow = digitalOceanAdapter({ fetch: fetcher, pollMs: 1, actionTimeoutMs: -1 });
		await expect(slow.createNode(creds(), spec())).rejects.toThrow(/took too long to create/);
		expect([...droplets.keys()]).toEqual([1]);
	});

	it('says when the token is read-only or missing a scope', async () => {
		readOnly = true;
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/read-only or missing a scope/
		);
	});

	it('explains limits, rate limits and an unreachable API', async () => {
		const answering = (status: number, id: string, message: string) =>
			digitalOceanAdapter({
				fetch: (async () => apiError(status, id, message)) as unknown as typeof fetch
			});
		await expect(
			answering(
				422,
				'unprocessable_entity',
				'creating this/these droplet(s) will exceed your droplet limit'
			).createNode(creds(), spec())
		).rejects.toThrow(/reached its DigitalOcean Droplet limit.*raise the limit/);
		await expect(
			answering(429, 'too_many_requests', 'API rate limit exceeded.').validate(creds())
		).rejects.toThrow(/rate limit was reached/);
		await expect(answering(500, 'server_error', 'oops').listRegions(creds())).rejects.toThrow(
			'DigitalOcean: oops'
		);
		const offline = digitalOceanAdapter({
			fetch: (async () => {
				throw new TypeError('fetch failed');
			}) as unknown as typeof fetch
		});
		await expect(offline.validate(creds())).rejects.toThrow(
			/Couldn’t reach DigitalOcean: fetch failed/
		);
	});

	it('won’t reuse a name, and only lists and destroys Droplets it tagged', async () => {
		const first = await adapter.createNode(creds(), spec());
		await expect(adapter.createNode(creds(), spec({ name: 'DO-Node' }))).rejects.toThrow(
			/already has a Droplet called do-node/
		);
		await expect(adapter.createNode(creds(), spec({ name: 'theirs' }))).rejects.toThrow(
			/already has a Droplet called theirs/
		);
		for (const name of ['b', 'c', 'd']) await adapter.createNode(creds(), spec({ name }));
		// four Droplets: two pages
		const listed = await adapter.listNodes(creds());
		expect(listed.map((n) => n.name)).toEqual(['do-node', 'b', 'c', 'd']);
		expect(listed[0]).toMatchObject({ id: first.id, address: first.address, status: 'running' });

		expect(await adapter.getNode(creds(), '1')).toBeNull();
		await expect(adapter.destroyNode(creds(), '1')).rejects.toThrow(
			/theirs wasn't created by Tramline/
		);
		expect(droplets.has(1)).toBe(true);
		await expect(adapter.getNode(creds(), 'nyc3/theirs')).rejects.toThrow(/isn't a DigitalOcean/);

		await adapter.destroyNode(creds(), first.id);
		expect(await adapter.getNode(creds(), first.id)).toBeNull();
		await adapter.destroyNode(creds(), first.id);
	});

	it('resizes the CPU and memory of a Droplet it tagged, keeping its disk', async () => {
		const node = await adapter.createNode(creds(), spec());
		const droplet = droplets.get(Number(node.id))!;
		Object.assign(droplet, { status: 'active', disk: 25 });
		await adapter.resize!(creds(), node.id, 's-2vcpu-4gb');
		expect(dropletActions).toEqual([
			`${node.id} shutdown`,
			`${node.id} resize s-2vcpu-4gb`,
			`${node.id} power_on`
		]);
		expect(droplet.size_slug).toBe('s-2vcpu-4gb');
		expect(droplet.status).toBe('active');

		// nothing is stopped for a size that isn't there or can't hold the disk
		dropletActions = [];
		await expect(adapter.resize!(creds(), node.id, 's-99')).rejects.toThrow(/no size s-99/);
		await expect(adapter.resize!(creds(), node.id, 's-1vcpu-512mb-10gb')).rejects.toThrow(
			/can't hold/
		);
		await expect(adapter.resize!(creds(), '1', 's-2vcpu-4gb')).rejects.toThrow(/left alone/);
		expect(dropletActions).toEqual([]);
	});

	it('powers a Droplet on again when its size cannot change', async () => {
		const node = await adapter.createNode(creds(), spec());
		const droplet = droplets.get(Number(node.id))!;
		Object.assign(droplet, { status: 'active', disk: 25 });
		const from = droplet.size_slug;
		noRoomFor = 's-2vcpu-4gb';
		await expect(adapter.resize!(creds(), node.id, noRoomFor)).rejects.toThrow(
			/is running at its old size/
		);
		noRoomFor = null;
		expect(droplet).toMatchObject({ status: 'active', size_slug: from });

		// one left off with its new size is powered on when asked again
		droplet.status = 'off';
		await adapter.resize!(creds(), node.id, from);
		expect(droplet.status).toBe('active');
	});

	it('power cycles Droplets it tagged, and powers on one that is off', async () => {
		const node = await adapter.createNode(creds(), spec());
		await adapter.restart!(creds(), node.id);
		droplets.get(Number(node.id))!.status = 'off';
		await adapter.restart!(creds(), node.id);
		expect(dropletActions).toEqual([`${node.id} power_cycle`, `${node.id} power_on`]);
		expect(droplets.get(Number(node.id))!.status).toBe('active');

		await expect(adapter.restart!(creds(), '1')).rejects.toThrow(
			/theirs wasn't created by Tramline/
		);
		await expect(adapter.restart!(creds(), '999999')).rejects.toThrow(/There is no Droplet/);
		expect(dropletActions).toHaveLength(2);
	});

	it('opens TCP 80 and 443 to an edge Droplet only, through its own firewall', async () => {
		const node = await adapter.createNode(creds(), spec());
		const other = await adapter.createNode(creds(), spec({ name: 'other' }));

		await adapter.setEdge!(creds(), node.id, true);
		const edge = firewall('tramline-edge')!;
		expect(edge.droplet_ids).toEqual([Number(node.id)]);
		// by ID, never by tag, so it opens no other node
		expect(edge.tags).toEqual([]);
		expect(edge.inbound_rules).toEqual([
			expect.objectContaining({ protocol: 'tcp', ports: '80' }),
			expect.objectContaining({ protocol: 'tcp', ports: '443' })
		]);
		expect(edge.outbound_rules).toEqual([]);

		// opening again changes nothing
		let before = requests.length;
		await adapter.setEdge!(creds(), node.id, true);
		expect(writes(before)).toEqual([]);

		await adapter.setEdge!(creds(), other.id, true);
		await adapter.setEdge!(creds(), node.id, false);
		expect(edge.droplet_ids).toEqual([Number(other.id)]);
		before = requests.length;
		await adapter.setEdge!(creds(), node.id, false);
		expect(writes(before)).toEqual([]);

		// a Droplet that's gone has nothing to close, and can't be opened
		await adapter.setEdge!(creds(), '424242', false);
		await expect(adapter.setEdge!(creds(), '424242', true)).rejects.toThrow(
			/There is no Droplet 424242/
		);
	});

	it('closes nothing when there is no edge firewall yet', async () => {
		const node = await adapter.createNode(creds(), spec());
		const before = requests.length;
		await adapter.setEdge!(creds(), node.id, false);
		expect(writes(before)).toEqual([]);
	});

	it('only touches Droplets, firewalls and keys it created', async () => {
		await expect(adapter.setEdge!(creds(), '1', true)).rejects.toThrow(/left alone/);
		const node = await adapter.createNode(creds(), spec());

		// an edge firewall someone applied to a tag would open every node with it
		firewalls.set('fw-edge', {
			id: 'fw-edge',
			name: 'tramline-edge',
			status: 'succeeded',
			droplet_ids: [],
			tags: ['tramline'],
			inbound_rules: ['80', '443'].map((ports) => ({ protocol: 'tcp', ports, sources: anywhere })),
			outbound_rules: []
		});
		await expect(adapter.setEdge!(creds(), node.id, true)).rejects.toThrow(
			/firewall tramline-edge wasn't created by Tramline/
		);
		await expect(adapter.setEdge!(creds(), node.id, false)).rejects.toThrow(
			/firewall tramline-edge wasn't created by Tramline/
		);
		expect(firewalls.get('fw-edge')!.droplet_ids).toEqual([]);

		// a rule someone added to the mesh firewall
		firewall('tramline-mesh')!.inbound_rules.push({
			protocol: 'tcp',
			ports: '22',
			sources: anywhere
		});
		await expect(adapter.createNode(creds(), spec({ name: 'b' }))).rejects.toThrow(
			/firewall tramline-mesh wasn't created by Tramline/
		);
		firewall('tramline-mesh')!.inbound_rules.pop();

		// a key with Tramline's name that isn't its throwaway key
		keys.clear();
		keys.set(10, {
			id: 10,
			name: 'tramline-no-login',
			public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc someone@laptop',
			fingerprint: 'fp:10'
		});
		await expect(adapter.createNode(creds(), spec({ name: 'c' }))).rejects.toThrow(
			/SSH key tramline-no-login wasn't created by Tramline/
		);
		expect([...droplets.values()].map((d) => d.name)).toEqual(['theirs', 'do-node']);
	});

	it('opens public ports to one Droplet, through a firewall of its own', async () => {
		const node = await adapter.createNode(creds(), spec());
		const other = await adapter.createNode(creds(), spec({ name: 'other' }));
		const name = `tramline-ports-${node.id}`;

		// two Droplets at once don't get in each other's way
		await Promise.all([
			adapter.setPorts!(creds(), node.id, [admin, mail]),
			adapter.setPorts!(creds(), other.id, [{ port: 993, allow: ['203.0.113.200/24'] }])
		]);
		expect(firewall(name)).toMatchObject({
			droplet_ids: [Number(node.id)],
			tags: [],
			outbound_rules: []
		});
		// it returned once the ports were open
		expect(open(node.id)).toEqual(['25 0.0.0.0/0', '9443 198.51.100.0/24 203.0.113.7/32']);
		expect(open(other.id)).toEqual(['993 203.0.113.0/24']);

		// again, in another order, changes nothing
		const before = requests.length;
		await adapter.setPorts!(creds(), node.id, [
			mail,
			{ ...admin, allow: [...admin.allow].reverse() }
		]);
		expect(writes(before)).toEqual([]);

		// other addresses, then one port fewer, in the same firewall and in one step
		const { id } = firewall(name)!;
		await adapter.setPorts!(creds(), node.id, [mail, { ...admin, allow: ['203.0.113.8'] }]);
		expect(open(node.id)).toEqual(['25 0.0.0.0/0', '9443 203.0.113.8/32']);
		await adapter.setPorts!(creds(), node.id, [mail]);
		expect(open(node.id)).toEqual(['25 0.0.0.0/0']);
		expect(writes(before)).toEqual([`PUT firewalls/${id}`, `PUT firewalls/${id}`]);
		expect(firewall(name)!.droplet_ids).toEqual([Number(node.id)]);

		await adapter.setPorts!(creds(), node.id, []);
		expect(firewall(name)).toBeUndefined();
		const closed = requests.length;
		await adapter.setPorts!(creds(), node.id, []);
		expect(writes(closed)).toEqual([]);
		expect(open(other.id)).toEqual(['993 203.0.113.0/24']);
	});

	it('keeps public ports and edge ports apart, whichever comes first', async () => {
		const node = await adapter.createNode(creds(), spec());
		const id = Number(node.id);
		await adapter.setEdge!(creds(), node.id, true);
		await adapter.setPorts!(creds(), node.id, [mail]);
		expect(firewall('tramline-edge')!.droplet_ids).toEqual([id]);
		await adapter.setEdge!(creds(), node.id, false);
		expect(open(node.id)).toEqual(['25 0.0.0.0/0']);
		await adapter.setEdge!(creds(), node.id, true);
		await adapter.setPorts!(creds(), node.id, []);
		expect(firewall('tramline-edge')!.droplet_ids).toEqual([id]);
		expect(open(node.id)).toEqual([]);
	});

	it('says when DigitalOcean did not put a change on the Droplet, and tries again', async () => {
		const hasty = digitalOceanAdapter({ fetch: fetcher, pollMs: 1, firewallTimeoutMs: 5 });
		const node = await adapter.createNode(creds(), spec());
		await adapter.setPorts!(creds(), node.id, [mail, admin]);
		firewallEnds = 'failed';
		await expect(adapter.setPorts!(creds(), node.id, [mail])).rejects.toThrow(
			/couldn’t put the firewall tramline-ports-\d+ on its Droplet/
		);
		// the port that should be closed is still open, so asking again sends it again
		expect(open(node.id)).toHaveLength(2);
		firewallEnds = 'waiting';
		await expect(hasty.setPorts!(creds(), node.id, [mail])).rejects.toThrow(/took too long/);
		firewallEnds = 'succeeded';
		await adapter.setPorts!(creds(), node.id, [mail]);
		expect(open(node.id)).toEqual(['25 0.0.0.0/0']);
	});

	it('closes the ports even when the token cannot delete firewalls', async () => {
		const node = await adapter.createNode(creds(), spec());
		await adapter.setPorts!(creds(), node.id, [mail]);
		unscoped.add('DELETE firewalls');
		await adapter.setPorts!(creds(), node.id, []);
		expect(open(node.id)).toEqual([]);
		// the empty firewall it had to leave opens nothing; opening again puts the Droplet back
		await adapter.setPorts!(creds(), node.id, [mail]);
		expect(open(node.id)).toEqual(['25 0.0.0.0/0']);
		unscoped.clear();
		await adapter.setPorts!(creds(), node.id, []);
		expect(firewall(`tramline-ports-${node.id}`)).toBeUndefined();
	});

	it('leaves Droplets and ports firewalls it did not make alone', async () => {
		await expect(adapter.setPorts!(creds(), '1', [mail])).rejects.toThrow(
			/theirs wasn't created by Tramline/
		);
		await expect(adapter.setPorts!(creds(), '1', [])).rejects.toThrow(/left alone/);
		const node = await adapter.createNode(creds(), spec());
		const id = Number(node.id);
		const name = `tramline-ports-${id}`;
		const rule = { protocol: 'tcp', ports: '25', sources: { addresses: ['203.0.113.7'] } };
		const theirs: Partial<FakeFirewall>[] = [
			// on another machine too, or on a tag
			{ droplet_ids: [id, 1] },
			{ tags: ['env:prod'] },
			// with rules Tramline doesn't make
			{ outbound_rules: [{ protocol: 'tcp', ports: '0', destinations: anywhere }] },
			{ inbound_rules: [{ ...rule, protocol: 'udp' }] },
			{ inbound_rules: [{ ...rule, ports: '8000-9000' }] },
			{ inbound_rules: [{ ...rule, sources: anywhere }] },
			{ inbound_rules: [{ ...rule, sources: { ...rule.sources, tags: ['env:prod'] } }] }
		];
		for (const change of theirs) {
			const made = {
				id: 'fw-theirs',
				name,
				status: 'succeeded',
				droplet_ids: [id],
				tags: [],
				inbound_rules: [rule],
				outbound_rules: [],
				...change
			};
			firewalls.set('fw-theirs', made);
			for (const ports of [[mail], []]) {
				await expect(adapter.setPorts!(creds(), node.id, ports)).rejects.toThrow(
					new RegExp(`firewall ${name} wasn't created by Tramline`)
				);
			}
			expect(firewalls.get('fw-theirs')).toBe(made);
		}
		// removing the node leaves it too
		await adapter.destroyNode(creds(), node.id);
		expect(firewalls.has('fw-theirs')).toBe(true);
	});

	it('leaves one ports firewall when two calls each made one', async () => {
		const node = await adapter.createNode(creds(), spec());
		await Promise.all([
			adapter.setPorts!(creds(), node.id, [mail]),
			adapter.setPorts!(creds(), node.id, [admin])
		]);
		await adapter.setPorts!(creds(), node.id, [mail]);
		expect(open(node.id)).toEqual(['25 0.0.0.0/0']);
		await Promise.all([
			adapter.setPorts!(creds(), node.id, []),
			adapter.setPorts!(creds(), node.id, [])
		]);
		expect([...firewalls.values()].map((f) => f.name)).toEqual(['tramline-mesh']);
	});

	it('removes the ports firewall with the Droplet, also when a try stopped half-way', async () => {
		const node = await adapter.createNode(creds(), spec());
		await adapter.setPorts!(creds(), node.id, [mail]);
		unscoped.add('DELETE firewalls');
		// a token that can't delete firewalls doesn't keep the node from being removed
		await adapter.destroyNode(creds(), node.id);
		expect(droplets.has(Number(node.id))).toBe(false);
		expect(firewall(`tramline-ports-${node.id}`)?.droplet_ids ?? []).toEqual([]);
		unscoped.clear();
		await adapter.destroyNode(creds(), node.id);
		expect(firewall(`tramline-ports-${node.id}`)).toBeUndefined();

		// a Droplet that went away by itself
		const second = await adapter.createNode(creds(), spec());
		await adapter.setPorts!(creds(), second.id, [mail]);
		droplets.delete(Number(second.id));
		await expect(adapter.setPorts!(creds(), second.id, [mail])).rejects.toThrow(
			`There is no Droplet ${second.id}`
		);
		await adapter.setPorts!(creds(), second.id, []);
		expect(firewall(`tramline-ports-${second.id}`)).toBeUndefined();
	});

	it('explains DigitalOcean’s firewall limits and errors, and changes nothing', async () => {
		const node = await adapter.createNode(creds(), spec());
		const before = requests.length;
		await expect(
			adapter.setPorts!(
				creds(),
				node.id,
				Array.from({ length: MAX_RULES + 1 }, (_, n) => ({ ...mail, port: 1000 + n }))
			)
		).rejects.toThrow(/allows 50 rules in a firewall, and this Droplet's public ports need 51/);
		// every range of 1 to 32 addresses in two documentation blocks: 1,008 of them
		const allow = ['203.0.113', '198.51.100'].flatMap((block) =>
			[32, 31, 30, 29, 28, 27].flatMap((bits) =>
				Array.from(
					{ length: 2 ** (bits - 24) },
					(_, n) => `${block}.${n * 2 ** (32 - bits)}/${bits}`
				)
			)
		);
		await expect(adapter.setPorts!(creds(), node.id, [{ port: 25, allow }])).rejects.toThrow(
			/allows 1000 addresses in a firewall rule, and port 25 lists 1008/
		);
		for (const allow of [[], ['somewhere'], ['203.0.113.300'], ['203.0.113.0/33']]) {
			await expect(adapter.setPorts!(creds(), node.id, [{ port: 25, allow }])).rejects.toThrow(
				/nobody allowed|isn't an IPv4 address/
			);
		}
		expect(writes(before)).toEqual([]);
		readOnly = true;
		await expect(adapter.setPorts!(creds(), node.id, [mail])).rejects.toThrow(/may be read-only/);
		readOnly = false;
		// the same port twice is one port, and anyone includes everyone
		await adapter.setPorts!(creds(), node.id, [mail, { port: 25, allow: ['203.0.113.7'] }]);
		expect(open(node.id)).toEqual(['25 0.0.0.0/0']);
	});

	it('names Droplets the way hostnames allow', () => {
		expect(dropletName('do-node')).toBe('do-node');
		expect(dropletName('GPU_Box.1')).toBe('gpu-box-1');
		expect(dropletName('1st')).toBe('tl-1st');
		expect(dropletName('a'.repeat(70))).toHaveLength(63);
		const started = performance.now();
		expect(dropletName(`a${'-'.repeat(100_000)}b`)).toBe('a-b');
		expect(performance.now() - started).toBeLessThan(100);
	});
});

// a real account: TRAMLINE_DIGITALOCEAN_TOKEN, and optionally _REGION and _OFFER
describe.skipIf(!process.env.TRAMLINE_DIGITALOCEAN_TOKEN)(
	'DigitalOcean adapter against DigitalOcean',
	() => {
		it('passes the conformance suite', { timeout: 20 * 60_000 }, async () => {
			const steps = await conformance(digitalOceanAdapter(), {
				credentials: creds({ token: process.env.TRAMLINE_DIGITALOCEAN_TOKEN! }),
				region: process.env.TRAMLINE_DIGITALOCEAN_REGION ?? 'nyc3',
				offer: process.env.TRAMLINE_DIGITALOCEAN_OFFER ?? 's-1vcpu-512mb-10gb',
				pollMs: 5_000
			});
			expect(steps).toContain('no orphans');
		});
	}
);
