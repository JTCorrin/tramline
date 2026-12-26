import { cidr, conformance, type MachinePort, type NodeSpec } from '@tramline/adapter-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { API } from './client';
import { instanceName, portsGroup, userData, vultrAdapter, type VultrCredentials } from './index';

/**
 * A fake Vultr API v2: enough of regions, plans, operating systems,
 * instances and firewall groups. Lists come three to a page with a cursor in
 * `meta.links.next`, so paging is exercised. A new instance's `main_ip` is
 * 0.0.0.0 until it has been looked at once, as Vultr's is for its first
 * seconds. Deleting a firewall group that's in use works, and leaves its
 * instances without one, as Vultr's does; a group without rules lets
 * everything through. Vultr doesn't say whether deleting a rule numbers the
 * others again, so the fake does, which is the harder case.
 */

const KEY = 'A'.repeat(36);
const PAGE = 3;

const creds = (overrides: Partial<VultrCredentials> = {}): VultrCredentials => ({
	apiKey: KEY,
	...overrides
});

interface FakeInstance {
	id: string;
	label: string;
	hostname: string;
	region: string;
	plan: string;
	os_id: number;
	main_ip: string;
	status: string;
	power_status: string;
	server_status: string;
	tags: string[];
	firewall_group_id: string;
	default_password: string;
	body?: Record<string, unknown>;
	looks: number;
	/** A change that shows once `lingers` runs out. */
	pending?: { gone: true } | { firewall_group_id: string };
}
interface FakeGroup {
	id: string;
	description: string;
	rules: Record<string, unknown>[];
}

let instances: Map<string, FakeInstance>;
let groups: Map<string, FakeGroup>;
let requests: string[];
/** Starts and reboots asked for: `<id> <action>`. */
let powerCalls: string[];
/** Plans whose create Vultr refuses, and calls that fail once with a 500. */
let refused: Set<string>;
let failing: Set<string>;
/** Calls that do their work, then answer with a 500 once. */
let failingAfter: Set<string>;
/** How many firewall groups the account can have. */
let maxGroups: number;
/** Vultr doesn't say how long a group's description can be. */
let maxDescription: number;
/** How many more times a deleted instance is still found, or a moved one is in its old group. */
let lingers: number;
/** What's open to the first instance made, after each change. */
let history: string[][];
let seq: number;
let ips: number;
/** Vultr takes its time to assign addresses. */
let slowAddress: boolean;

const REGIONS = [
	{ id: 'ams', city: 'Amsterdam', country: 'NL', continent: 'Europe', options: [] },
	{ id: 'ewr', city: 'New Jersey', country: 'US', continent: 'North America', options: [] },
	{ id: 'fra', city: 'Frankfurt', country: 'DE', continent: 'Europe', options: [] },
	{ id: 'sao', city: 'São Paulo', country: 'BR', continent: 'South America', options: [] },
	{ id: 'sgp', city: 'Singapore', country: 'SG', continent: 'Asia', options: [] }
];

const plan = (
	id: string,
	type: string,
	vcpu_count: number,
	ram: number,
	disk: number,
	bandwidth: number,
	monthly_cost: number,
	hourly_cost: number | undefined,
	locations: string[],
	extra: Record<string, unknown> = {}
) => ({
	id,
	vcpu_count,
	ram,
	disk,
	disk_count: 1,
	bandwidth,
	monthly_cost,
	...(hourly_cost === undefined ? {} : { hourly_cost }),
	type,
	locations,
	deploy_ondemand: true,
	deploy_preemptible: false,
	location_cost: {},
	gpu_brand: 'none',
	...extra
});

const ALL = ['ams', 'ewr', 'fra', 'sao', 'sgp'];
const PLANS = [
	// IPv6-only: the cheapest, and no use to the mesh
	plan('vc2-1c-0.5gb-v6', 'vc2', 1, 512, 10, 512, 2.5, 0.003, ['ewr', 'ams']),
	plan('vc2-1c-0.5gb-free', 'vc2', 1, 512, 10, 0, 0, 0, ['ewr', 'ams']),
	plan('vc2-1c-0.5gb', 'vc2', 1, 512, 10, 512, 3.5, 0.0045, ['ewr']),
	// $5 a month is less than 730 hours at $0.007; dearer in São Paulo
	plan('vc2-1c-1gb', 'vc2', 1, 1024, 25, 1024, 5, 0.007, ALL, {
		location_cost: { sao: { monthly_cost: 7.5, hourly_cost: 0.01 } }
	}),
	plan('vhp-1c-1gb-amd', 'vhp', 1, 1024, 25, 2048, 6, 0.008, ALL, { cpu_vendor: 'AMD' }),
	// no hourly price given: the monthly one spread over the month
	plan('vhf-1c-2gb', 'vhf', 1, 2048, 64, 2048, 12, undefined, ALL),
	plan('vc2-2c-4gb', 'vc2', 2, 4096, 80, 3072, 20, 0.027, ALL),
	plan('voc-c-2c-4gb-50s-amd', 'voc', 2, 4096, 50, 5120, 40, 0.055, ['ams', 'fra']),
	plan('vc2-16c-64gb', 'vc2', 16, 65536, 1280, 10240, 320, 0.476, ALL),
	plan('vc2-24c-96gb', 'vc2', 24, 98304, 1600, 15360, 640, 0.952, ALL),
	plan('vx1-g-2c-8g', 'vx1', 2, 8192, 1, 5120, 43.8, 0.06, ALL, {
		storage_type: 'block_storage'
	}),
	plan('vcg-a16-2c-8g-2vram', 'vcg', 2, 8192, 50, 1024, 43, 0.059, ALL, {
		gpu_brand: 'nvidia',
		gpu_count: 1,
		gpu_vram_gb: 2
	}),
	plan('vhf-2c-4gb', 'vhf', 2, 4096, 128, 3072, 24, 0.033, ['sgp'], { deploy_ondemand: false })
];

const OS = [
	{ id: 1743, name: 'Ubuntu 22.04 LTS x64', arch: 'x64', family: 'ubuntu' },
	{ id: 477, name: 'Debian 11 x64 (bullseye)', arch: 'x64', family: 'debian' },
	{ id: 2284, name: 'Ubuntu 24.04 LTS x64', arch: 'x64', family: 'ubuntu' },
	{ id: 2760, name: 'Ubuntu 26.04 LTS x64', arch: 'x64', family: 'ubuntu' }
];

const uuid = () => {
	const n = String(++seq).padStart(12, '0');
	return `0b6a3e2c-8f1d-4c39-9d2e-${n}`;
};

function reset() {
	instances = new Map();
	groups = new Map();
	requests = [];
	powerCalls = [];
	refused = new Set();
	failing = new Set();
	failingAfter = new Set();
	maxGroups = 100;
	maxDescription = 255;
	lingers = 0;
	history = [];
	seq = 1000;
	ips = 0;
	slowAddress = false;
	// someone else's instance and firewall group in the same account
	instances.set('theirs', {
		id: 'theirs',
		label: 'theirs',
		hostname: 'theirs',
		region: 'ewr',
		plan: 'vc2-1c-1gb',
		os_id: 2284,
		main_ip: '203.0.113.9',
		status: 'active',
		power_status: 'running',
		server_status: 'ok',
		tags: ['prod'],
		firewall_group_id: 'their-group',
		default_password: 'hunter2',
		looks: 9
	});
	groups.set('their-group', {
		id: 'their-group',
		description: 'web',
		rules: [
			{ id: 1, ip_type: 'v4', protocol: 'tcp', subnet: '0.0.0.0', subnet_size: 0, port: '22' }
		]
	});
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const apiError = (status: number, error: string) => json({ error, status }, status);

/** Vultr's cursor paging, three to a page whatever `per_page` asks for. */
function page<T>(url: URL, key: string, all: T[]) {
	expect(url.searchParams.get('per_page')).toBe('100');
	const cursor = url.searchParams.get('cursor');
	const start = cursor ? Number(atob(cursor).replace('next:', '')) : 0;
	const next = start + PAGE < all.length ? btoa(`next:${start + PAGE}`) : '';
	return json({
		[key]: all.slice(start, start + PAGE),
		meta: { total: all.length, links: { next, prev: '' } }
	});
}

const view = (i: FakeInstance) => {
	// the address is assigned a moment after the create
	if (i.looks++ >= 1 && i.main_ip === '0.0.0.0' && !slowAddress) {
		i.main_ip = `198.51.100.${++ips % 250}`;
	}
	const { body: _body, looks: _looks, default_password: _password, pending: _p, ...rest } = i;
	return { ...rest, tag: rest.tags[0] ?? '' };
};

/** What's open to an instance: `udp/51820`, `tcp/25`, `tcp/993 from 203.0.113.7/32`. */
function openTo(id: string) {
	const instance = instances.get(id);
	if (!instance) return ['gone'];
	const rules = groups.get(instance.firewall_group_id)?.rules ?? [];
	if (!rules.length) return ['everything'];
	return rules
		.map((r) => {
			const from = `${r.subnet}/${r.subnet_size}`;
			return `${r.protocol}/${r.port}${from === '0.0.0.0/0' ? '' : ` from ${from}`}`;
		})
		.sort();
}

async function handle(url: URL, init: RequestInit): Promise<Response> {
	const response = await answer(url, init);
	const call = `${init.method ?? 'GET'} ${url.pathname.replace(/^\/v2\//, '')}`;
	const first = [...instances.values()].find((i) => i.tags.includes('tramline'));
	if (first && !call.startsWith('GET')) history.push(openTo(first.id));
	return failingAfter.delete(call) ? apiError(500, 'Internal server error') : response;
}

async function answer(url: URL, init: RequestInit): Promise<Response> {
	const method = init.method ?? 'GET';
	expect(url.href.startsWith(API)).toBe(true);
	const path = url.pathname.replace(/^\/v2\//, '');
	const call = `${method} ${path}`;
	requests.push(call);
	if (new Headers(init.headers).get('authorization') !== `Bearer ${KEY}`) {
		return apiError(401, 'Invalid API token.');
	}
	if (failing.has(call)) {
		failing.delete(call);
		return apiError(500, 'Internal server error');
	}
	const body = init.body ? JSON.parse(String(init.body)) : null;
	let m: RegExpMatchArray | null;

	if (path === 'regions') return page(url, 'regions', REGIONS);
	if (path === 'plans') {
		expect(url.searchParams.get('type')).toBe('all');
		return page(url, 'plans', PLANS);
	}
	if (path === 'os') return page(url, 'os', OS);

	if (path === 'firewalls') {
		if (method === 'GET') {
			return page(
				url,
				'firewall_groups',
				[...groups.values()].map((g) => ({
					id: g.id,
					description: g.description,
					rule_count: g.rules.length,
					instance_count: [...instances.values()].filter((i) => i.firewall_group_id === g.id)
						.length,
					max_rule_count: 50
				}))
			);
		}
		if (groups.size >= maxGroups) return apiError(400, 'Too many firewall groups.');
		const group = { id: uuid(), description: body.description.slice(0, maxDescription), rules: [] };
		groups.set(group.id, group);
		return json({ firewall_group: { id: group.id, description: group.description } }, 201);
	}
	if ((m = path.match(/^firewalls\/([^/]+)$/))) {
		if (!groups.has(m[1]!)) return apiError(404, 'Firewall group not found.');
		groups.delete(m[1]!);
		for (const i of instances.values()) {
			if (i.firewall_group_id === m[1]) i.firewall_group_id = '';
		}
		return new Response(null, { status: 204 });
	}
	if ((m = path.match(/^firewalls\/([^/]+)\/rules$/))) {
		const group = groups.get(m[1]!);
		if (!group) return apiError(404, 'Firewall group not found.');
		if (method === 'GET') return page(url, 'firewall_rules', group.rules);
		if (group.rules.length >= 50) return apiError(400, 'Maximum number of rules reached.');
		expect(body.ip_type).toBe('v4');
		expect(cidr(`${body.subnet}/${body.subnet_size}`)).toBe(`${body.subnet}/${body.subnet_size}`);
		expect(body.port).toMatch(/^\d+$/);
		expect(body.notes.length).toBeLessThanOrEqual(255);
		const rule = { id: group.rules.length + 1, action: 'accept', source: '', ...body };
		group.rules.push(rule);
		return json({ firewall_rule: rule }, 201);
	}
	if ((m = path.match(/^firewalls\/([^/]+)\/rules\/(\d+)$/)) && method === 'DELETE') {
		const group = groups.get(m[1]!);
		const at = group?.rules.findIndex((r) => r.id === Number(m![2])) ?? -1;
		if (!group || at < 0) return apiError(404, 'Firewall rule not found.');
		group.rules.splice(at, 1);
		group.rules.forEach((rule, i) => (rule.id = i + 1));
		return new Response(null, { status: 204 });
	}

	if (path === 'instances' && method === 'GET') {
		const tag = url.searchParams.get('tag');
		const label = url.searchParams.get('label');
		return page(
			url,
			'instances',
			[...instances.values()]
				.filter((i) => (!tag || i.tags.includes(tag)) && (!label || i.label === label))
				.map(view)
		);
	}
	if (path === 'instances') {
		const planned = PLANS.find((p) => p.id === body.plan);
		if (!planned) return apiError(400, 'Invalid plan.');
		if (!planned.locations.includes(body.region)) {
			return apiError(400, 'Plan is not available in the selected region.');
		}
		if (refused.has(body.plan)) {
			return apiError(400, 'Server add failed: You have reached the maximum monthly fee limit.');
		}
		expect(OS.some((o) => o.id === body.os_id)).toBe(true);
		if (body.firewall_group_id && !groups.has(body.firewall_group_id)) {
			return apiError(400, 'Invalid firewall group.');
		}
		const instance: FakeInstance = {
			id: uuid(),
			label: body.label ?? '',
			hostname: body.hostname ?? '',
			region: body.region,
			plan: body.plan,
			os_id: body.os_id,
			main_ip: '0.0.0.0',
			status: 'pending',
			power_status: 'running',
			server_status: 'none',
			tags: body.tags ?? [],
			firewall_group_id: body.firewall_group_id ?? '',
			default_password: 'v3ryS3cret!',
			body,
			looks: 0
		};
		instances.set(instance.id, instance);
		return json(
			{ instance: { ...view(instance), default_password: instance.default_password } },
			202
		);
	}
	if ((m = path.match(/^instances\/([^/]+)\/upgrades$/)) && method === 'GET') {
		const instance = instances.get(m[1]!);
		if (!instance) return apiError(404, 'Invalid instance-id.');
		const now = PLANS.find((p) => p.id === instance.plan)!;
		const plans = PLANS.filter(
			(p) =>
				p.id !== now.id &&
				p.locations.includes(instance.region!) &&
				p.vcpu_count >= now.vcpu_count &&
				p.ram >= now.ram &&
				p.disk >= now.disk
		).map((p) => p.id);
		return json({ upgrades: { plans } });
	}
	if ((m = path.match(/^instances\/([^/]+)\/(reboot|start)$/)) && method === 'POST') {
		const instance = instances.get(m[1]!);
		if (!instance) return apiError(404, 'Invalid instance-id.');
		powerCalls.push(`${instance.id} ${m[2]}`);
		instance.power_status = 'running';
		return new Response(null, { status: 204 });
	}
	if ((m = path.match(/^instances\/([^/]+)$/))) {
		const instance = instances.get(m[1]!);
		if (!instance) return apiError(404, 'Invalid instance-id.');
		if (method === 'GET') {
			if (instance.pending && lingers-- <= 0) {
				if ('gone' in instance.pending) {
					instances.delete(instance.id);
					return apiError(404, 'Invalid instance-id.');
				}
				Object.assign(instance, instance.pending, { pending: undefined });
			}
			// it has booted by the time it's looked at again after the create
			if (instance.looks >= 2) Object.assign(instance, { status: 'active', server_status: 'ok' });
			return json({ instance: view(instance) });
		}
		if (method === 'PATCH') {
			if (body.firewall_group_id && !groups.has(body.firewall_group_id)) {
				return apiError(400, 'Invalid firewall group.');
			}
			if (body.firewall_group_id && lingers > 0) instance.pending = body;
			else Object.assign(instance, body);
			return json({ instance: view(instance) }, 202);
		}
		if (method === 'DELETE') {
			if (lingers > 0) instance.pending = { gone: true };
			else instances.delete(instance.id);
			return new Response(null, { status: 204 });
		}
	}
	return apiError(405, `unexpected ${method} ${path}`);
}

const fetcher = (async (input: string | URL, init: RequestInit = {}) =>
	handle(new URL(String(input)), init)) as typeof fetch;

const adapter = vultrAdapter({ fetch: fetcher, pollMs: 1, changeTimeoutMs: 50 });

const spec = (overrides: Partial<NodeSpec> = {}): NodeSpec => ({
	name: 'vultr-node',
	region: 'ewr',
	offer: 'vc2-1c-1gb',
	install: {
		url: 'https://tramline.example.com',
		token: 'tljoin_abc',
		command: 'curl … | sudo sh'
	},
	userData: '#cloud-config',
	seedUrl: 'https://tramline.example.com/api/agent/v1/seed/x/',
	...overrides
});

const group = (name: string) => [...groups.values()].filter((g) => g.description === name);
const writes = (from: number) => requests.slice(from).filter((r) => !r.startsWith('GET'));
const decoded = (instance: FakeInstance) =>
	Buffer.from(String(instance.body!.user_data), 'base64').toString('utf8');

beforeEach(reset);

describe('Vultr adapter', () => {
	it('passes the conformance suite', async () => {
		const steps = await conformance(adapter, {
			credentials: creds(),
			invalidCredentials: creds({ apiKey: 'wrong' }),
			region: 'ewr',
			pollMs: 1
		});
		expect(steps).toContain('setPorts');
		expect(steps).toContain('no orphans');
		// only someone else's instance, and the firewall groups, are left
		expect([...instances.keys()]).toEqual(['theirs']);
		expect([...groups.values()].map((g) => g.description).sort()).toEqual([
			'tramline-edge',
			'tramline-mesh',
			'web'
		]);
	});

	it('checks the key is there', () => {
		const schema = adapter.credentials;
		expect(schema.safeParse(creds({ apiKey: '  ' })).success).toBe(false);
		expect(schema.safeParse(creds({ apiKey: 'AB CD' })).success).toBe(false);
		expect(schema.parse({ apiKey: ` ${KEY} ` })).toEqual({ apiKey: KEY });
	});

	it('explains a wrong key and a firewall group name that is taken', async () => {
		await expect(adapter.validate(creds({ apiKey: 'nope' }))).rejects.toThrow(
			/rejected the API key.*Access Control/
		);
		await adapter.validate(creds());
		groups.set('fake', { id: 'fake', description: 'tramline-mesh', rules: [] });
		await expect(adapter.validate(creds())).rejects.toThrow(/that Tramline didn't create/);
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/firewall group tramline-mesh wasn't created by Tramline/
		);
		expect(group('tramline-mesh')).toHaveLength(1);
		expect(groups.get('fake')!.rules).toEqual([]);
	});

	it('lists regions over every page', async () => {
		expect(await adapter.listRegions(creds())).toEqual([
			{ id: 'ams', name: 'ams (Amsterdam)' },
			{ id: 'ewr', name: 'ewr (New Jersey)' },
			{ id: 'fra', name: 'fra (Frankfurt)' },
			{ id: 'sao', name: 'sao (São Paulo)' },
			{ id: 'sgp', name: 'sgp (Singapore)' }
		]);
		// five regions, three to a page
		expect(requests.filter((r) => r === 'GET regions')).toHaveLength(2);
	});

	it('offers the region’s plans with IPv4 up to 16 vCPUs, priced by the hour up to the monthly cap', async () => {
		const offers = await adapter.listOffers(creds(), 'ewr');
		// no IPv6-only, free-tier, GPU, block-storage, unorderable or 24-vCPU plans
		expect(offers.map((o) => o.id)).toEqual([
			'vc2-1c-0.5gb',
			'vc2-1c-1gb',
			'vhp-1c-1gb-amd',
			'vhf-1c-2gb',
			'vc2-2c-4gb',
			'vc2-16c-64gb'
		]);
		expect(offers.find((o) => o.id === 'vc2-1c-1gb')).toEqual({
			id: 'vc2-1c-1gb',
			region: 'ewr',
			name: 'vc2-1c-1gb',
			vcpus: 1,
			memoryMb: 1024,
			diskGb: 25,
			arch: 'amd64',
			gpu: null,
			// $5 / 730 hours is less than the listed $0.007
			hourly: 0.006849,
			spotHourly: null,
			egressPerGb: 0.01,
			// 1 TB of traffic out a month included
			includedEgressGb: 1024
		});
		// the hourly rate when it's under the cap: $0.0045 is less than $3.50 / 730
		expect(offers[0]).toMatchObject({ hourly: 0.0045, memoryMb: 512, includedEgressGb: 512 });
		// no hourly price: $12 a month spread over 730 hours
		expect(offers.find((o) => o.id === 'vhf-1c-2gb')!.hourly).toBe(0.016438);

		// a region's own price, and only the plans sold there
		const sao = await adapter.listOffers(creds(), 'sao');
		// $0.01 an hour, under $7.50 / 730
		expect(sao.find((o) => o.id === 'vc2-1c-1gb')!.hourly).toBe(0.01);
		expect(sao.map((o) => o.id)).not.toContain('vc2-1c-0.5gb');
		expect((await adapter.listOffers(creds(), 'fra')).map((o) => o.id)).toContain(
			'voc-c-2c-4gb-50s-amd'
		);
		expect(await adapter.listOffers(creds(), 'sgp')).not.toContainEqual(
			expect.objectContaining({ id: 'vhf-2c-4gb' })
		);
		await expect(adapter.listOffers(creds(), 'moon')).rejects.toThrow(/no region called moon/);
		// thirteen plans, three to a page
		expect(requests.filter((r) => r === 'GET plans')).toHaveLength(4 * 5);
	});

	it('creates a tagged Ubuntu 24.04 instance behind the mesh group, with no password to use', async () => {
		const node = await adapter.createNode(creds(), spec({ name: 'Vultr_Node' }));
		const instance = [...instances.values()].find((i) => i.label === 'vultr-node')!;
		expect(node).toEqual({
			id: instance.id,
			name: 'vultr-node',
			region: 'ewr',
			status: 'provisioning',
			// read once Vultr assigned it
			address: instance.main_ip,
			instructions: null
		});
		expect(node.address).toMatch(/^198\.51\.100\.\d+$/);

		const [mesh] = group('tramline-mesh');
		expect(instance.body).toMatchObject({
			region: 'ewr',
			plan: 'vc2-1c-1gb',
			// looked up, not hardcoded
			os_id: 2284,
			label: 'vultr-node',
			hostname: 'vultr-node',
			tags: ['tramline'],
			firewall_group_id: mesh!.id,
			enable_ipv6: false,
			backups: 'disabled',
			activation_email: false
		});
		expect(instance.body).not.toHaveProperty('sshkey_id');
		const config = decoded(instance);
		expect(config).toMatch(/^#cloud-config/);
		expect(config).toContain("--token 'tljoin_abc'");
		expect(config).toContain(
			'ADDRESS=$(curl -fsS --max-time 5 http://169.254.169.254/v1/interfaces/0/ipv4/address || true)'
		);
		// root's password is locked before anything else runs
		expect(config).toContain(
			'runcmd:\n  - [passwd, --lock, root]\n  - [sh, /run/tramline-enroll.sh]'
		);

		expect(mesh!.rules).toEqual([
			expect.objectContaining({
				ip_type: 'v4',
				protocol: 'udp',
				port: '51820',
				subnet: '0.0.0.0',
				subnet_size: 0,
				notes: expect.stringMatching(/^tramline/)
			})
		]);

		expect(await adapter.getNode(creds(), node.id)).toMatchObject({
			status: 'running',
			region: 'ewr',
			address: node.address
		});

		// the next instance reuses the group
		const before = requests.length;
		await adapter.createNode(creds(), spec({ name: 'second', region: 'ams' }));
		expect(writes(before)).toEqual(['POST instances']);
	});

	it('returns without an address when Vultr is slow to assign one', async () => {
		slowAddress = true;
		const slow = vultrAdapter({ fetch: fetcher, pollMs: 1, addressTimeoutMs: 5 });
		const node = await slow.createNode(creds(), spec());
		expect(node.address).toBeNull();
		expect(instances.has(node.id)).toBe(true);
	});

	it('makes one mesh group when creates run at the same time', async () => {
		await Promise.all(['a', 'b', 'c'].map((name) => adapter.createNode(creds(), spec({ name }))));
		expect(group('tramline-mesh')).toHaveLength(1);
		const ids = new Set([...instances.values()].map((i) => i.firewall_group_id));
		expect(ids).toEqual(new Set(['their-group', group('tramline-mesh')[0]!.id]));
	});

	it('adds the mesh rule to its own group when it’s missing, keeping other rules', async () => {
		groups.set('ours', {
			id: 'ours',
			description: 'tramline-mesh',
			rules: [
				{ id: 1, ip_type: 'v4', protocol: 'tcp', subnet: '192.0.2.1', subnet_size: 32, port: '22' },
				{
					id: 2,
					ip_type: 'v4',
					protocol: 'icmp',
					subnet: '0.0.0.0',
					subnet_size: 0,
					notes: 'tramline: ping'
				}
			]
		});
		await adapter.createNode(creds(), spec());
		expect(groups.get('ours')!.rules.map((r) => `${r.protocol}/${r.port ?? ''}`)).toEqual([
			'tcp/22',
			'icmp/',
			'udp/51820'
		]);
		expect(group('tramline-mesh')).toHaveLength(1);
	});

	it('removes a group it couldn’t finish, so it isn’t mistaken for someone else’s', async () => {
		failing.add('POST firewalls/0b6a3e2c-8f1d-4c39-9d2e-000000001001/rules');
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/Internal server error/);
		expect(group('tramline-mesh')).toEqual([]);
		expect([...instances.keys()]).toEqual(['theirs']);
		await adapter.createNode(creds(), spec());
		expect(group('tramline-mesh')).toHaveLength(1);
	});

	it('removes the instance when the create fails after Vultr made it', async () => {
		// the instance exists, then reading its address fails
		const id = '0b6a3e2c-8f1d-4c39-9d2e-000000001002';
		failing.add(`GET instances/${id}`);
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/Internal server error/);
		expect(requests).toContain(`DELETE instances/${id}`);
		expect([...instances.keys()]).toEqual(['theirs']);
	});

	it('refuses sizes it can’t use, and explains what Vultr refuses', async () => {
		await expect(adapter.createNode(creds(), spec({ offer: 'vc2-1c-0.5gb-v6' }))).rejects.toThrow(
			/need a public IPv4 address/
		);
		await expect(
			adapter.createNode(creds(), spec({ offer: 'vcg-a16-2c-8g-2vram' }))
		).rejects.toThrow(/can't be used for a node/);
		await expect(adapter.createNode(creds(), spec({ offer: 'vc2-99c' }))).rejects.toThrow(
			/no size called vc2-99c/
		);
		await expect(
			adapter.createNode(creds(), spec({ offer: 'vc2-1c-0.5gb', region: 'fra' }))
		).rejects.toThrow(/isn't sold in fra/);
		refused.add('vc2-1c-1gb');
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/reached a Vultr limit: .*maximum monthly fee limit.*ask Vultr to raise the limit/
		);
		expect([...instances.keys()]).toEqual(['theirs']);
	});

	it('explains rate limits, refusals and an unreachable API', async () => {
		const answering = (status: number, error: string) =>
			vultrAdapter({ fetch: (async () => apiError(status, error)) as unknown as typeof fetch });
		await expect(answering(429, 'Rate limit reached').validate(creds())).rejects.toThrow(
			/rate limit was reached/
		);
		await expect(answering(403, 'Forbidden').validate(creds())).rejects.toThrow(
			/Vultr refused: Forbidden/
		);
		await expect(answering(500, 'oops').listRegions(creds())).rejects.toThrow('Vultr: oops');
		const empty = vultrAdapter({
			fetch: (async () => new Response('bad gateway', { status: 502 })) as unknown as typeof fetch
		});
		await expect(empty.listRegions(creds())).rejects.toThrow('Vultr: HTTP 502');
		const offline = vultrAdapter({
			fetch: (async () => {
				throw new TypeError('fetch failed');
			}) as unknown as typeof fetch
		});
		await expect(offline.validate(creds())).rejects.toThrow(/Couldn’t reach Vultr: fetch failed/);
	});

	it('says when Ubuntu 24.04 is gone', async () => {
		const noUbuntu = vultrAdapter({
			pollMs: 1,
			fetch: (async (input: string | URL, init: RequestInit = {}) => {
				const url = new URL(String(input));
				if (url.pathname === '/v2/os') return json({ os: [OS[0]], meta: { links: { next: '' } } });
				return handle(url, init);
			}) as typeof fetch
		});
		await expect(noUbuntu.createNode(creds(), spec())).rejects.toThrow(/Ubuntu 24.04/);
	});

	it('won’t reuse a name, and only lists and destroys instances it tagged', async () => {
		const first = await adapter.createNode(creds(), spec());
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/already has an instance called vultr-node/
		);
		for (const name of ['b', 'c', 'd']) await adapter.createNode(creds(), spec({ name }));
		// four instances of ours and one of theirs: two pages
		const listed = await adapter.listNodes(creds());
		expect(listed.map((n) => n.name)).toEqual(['b', 'c', 'd', 'vultr-node']);
		expect(listed[3]).toMatchObject({ id: first.id, address: first.address });

		// someone else's instance is never seen, deleted or changed
		expect(await adapter.getNode(creds(), 'theirs')).toBeNull();
		await expect(adapter.destroyNode(creds(), 'theirs')).rejects.toThrow(
			/theirs wasn't created by Tramline/
		);
		await expect(adapter.setEdge!(creds(), 'theirs', true)).rejects.toThrow(/left alone/);
		expect(instances.get('theirs')).toMatchObject({ firewall_group_id: 'their-group' });
		await expect(adapter.getNode(creds(), '../account')).rejects.toThrow(/isn't a Vultr/);

		await adapter.destroyNode(creds(), first.id);
		expect(await adapter.getNode(creds(), first.id)).toBeNull();
		await adapter.destroyNode(creds(), first.id);
	});

	it('upgrades the plan of an instance it tagged, and refuses a smaller one', async () => {
		const node = await adapter.createNode(creds(), spec());
		await adapter.resize!(creds(), node.id, 'vc2-2c-4gb');
		expect(instances.get(node.id)!.plan).toBe('vc2-2c-4gb');
		await expect(adapter.resize!(creds(), node.id, 'vc2-1c-1gb')).rejects.toThrow(/only upgrades/);
		await expect(adapter.resize!(creds(), node.id, 'nope')).rejects.toThrow(/only upgrades/);
	});

	it('reboots instances it tagged, and starts one that is stopped', async () => {
		const node = await adapter.createNode(creds(), spec());
		await adapter.restart!(creds(), node.id);
		instances.get(node.id)!.power_status = 'stopped';
		await adapter.restart!(creds(), node.id);
		expect(powerCalls).toEqual([`${node.id} reboot`, `${node.id} start`]);
		expect(instances.get(node.id)!.power_status).toBe('running');

		await expect(adapter.restart!(creds(), 'theirs')).rejects.toThrow(/left alone/);
		await expect(adapter.restart!(creds(), 'gone')).rejects.toThrow(/There is no instance/);
		expect(powerCalls).toHaveLength(2);
	});

	it('treats an instance deleted meanwhile as destroyed', async () => {
		const node = await adapter.createNode(creds(), spec());
		const racing = vultrAdapter({
			fetch: (async (input: string | URL, init: RequestInit = {}) => {
				const url = new URL(String(input));
				if (init.method === 'DELETE') instances.delete(node.id);
				return handle(url, init);
			}) as typeof fetch
		});
		await racing.destroyNode(creds(), node.id);
		failing.add(`DELETE instances/${node.id}`);
		instances.set(node.id, { ...instances.get('theirs')!, id: node.id, tags: ['tramline'] });
		await expect(adapter.destroyNode(creds(), node.id)).rejects.toThrow(/Internal server error/);
	});

	it('moves an edge instance to the edge group, which adds TCP 80 and 443', async () => {
		const node = await adapter.createNode(creds(), spec());
		const other = await adapter.createNode(creds(), spec({ name: 'other' }));
		const groupOf = (id: string) => groups.get(instances.get(id)!.firewall_group_id)!.description;

		await adapter.setEdge!(creds(), node.id, true);
		expect(groupOf(node.id)).toBe('tramline-edge');
		expect(groupOf(other.id)).toBe('tramline-mesh');
		const [edge] = group('tramline-edge');
		expect(edge!.rules.map((r) => `${r.protocol}/${r.port}`)).toEqual([
			'udp/51820',
			'tcp/80',
			'tcp/443'
		]);

		// opening again changes nothing
		let before = requests.length;
		await adapter.setEdge!(creds(), node.id, true);
		expect(writes(before)).toEqual([]);

		await adapter.setEdge!(creds(), node.id, false);
		expect(groupOf(node.id)).toBe('tramline-mesh');
		before = requests.length;
		await adapter.setEdge!(creds(), node.id, false);
		expect(writes(before)).toEqual([]);

		// an instance that's gone has nothing to close, and can't be opened
		await adapter.setEdge!(creds(), '424242', false);
		await expect(adapter.setEdge!(creds(), '424242', true)).rejects.toThrow(
			/There is no instance 424242/
		);
	});

	it('closes nothing when there is no edge group yet, and leaves someone else’s alone', async () => {
		const node = await adapter.createNode(creds(), spec());
		let before = requests.length;
		await adapter.setEdge!(creds(), node.id, false);
		expect(writes(before)).toEqual([]);

		groups.set('fake-edge', { id: 'fake-edge', description: 'tramline-edge', rules: [] });
		await expect(adapter.setEdge!(creds(), node.id, true)).rejects.toThrow(
			/firewall group tramline-edge wasn't created by Tramline/
		);
		before = requests.length;
		await adapter.setEdge!(creds(), node.id, false);
		expect(writes(before)).toEqual([]);
		expect(groups.get('fake-edge')!.rules).toEqual([]);
	});

	describe('public ports', () => {
		const MAIL: MachinePort = { port: 25, allow: ['0.0.0.0/0'] };
		const IMAPS: MachinePort = { port: 993, allow: ['0.0.0.0/0'] };
		const ADMIN: MachinePort = { port: 9443, allow: ['203.0.113.7', '198.51.100.0/24'] };
		const ADMIN_OPEN = ['tcp/9443 from 198.51.100.0/24', 'tcp/9443 from 203.0.113.7/32'];
		const EDGE = ['tcp/443', 'tcp/80'];

		/** A new node, with `history` starting from now. */
		const make = async (name = 'mail') => {
			const { id } = await adapter.createNode(creds(), spec({ name }));
			history = [];
			return id;
		};
		const own = (id: string) => group(portsGroup(id));
		const groupOf = (id: string) => groups.get(instances.get(id)!.firewall_group_id)!.description;
		/** The path of the next thing Vultr makes. */
		const nextId = () => `0b6a3e2c-8f1d-4c39-9d2e-${String(seq + 1).padStart(12, '0')}`;
		const names = () => [...groups.values()].map((g) => g.description).sort();

		it('opens ports in a group of the instance’s own, and goes back when they close', async () => {
			const id = await make();
			const other = await adapter.createNode(creds(), spec({ name: 'other' }));
			const before = requests.length;
			// the PATCH takes a moment to show
			lingers = 2;
			await adapter.setPorts!(creds(), id, [ADMIN, MAIL]);
			const [made] = own(id);
			expect(openTo(id)).toEqual(['tcp/25', ...ADMIN_OPEN, 'udp/51820']);
			expect(made!.rules.find((r) => r.port === '25')).toMatchObject({
				ip_type: 'v4',
				protocol: 'tcp',
				subnet: '0.0.0.0',
				subnet_size: 0,
				notes: 'tramline: a service’s public port 25'
			});
			// complete before the instance moves into it
			const rule = `POST firewalls/${made!.id}/rules`;
			expect(writes(before)).toEqual([
				'POST firewalls',
				rule,
				rule,
				rule,
				rule,
				`PATCH instances/${id}`
			]);
			expect(openTo(other.id)).toEqual(['udp/51820']);

			// the same again, in another order and spelling: nothing changes
			const again = requests.length;
			await adapter.setPorts!(creds(), id, [
				MAIL,
				{ port: 9443, allow: ['198.51.100.9/24', '203.0.113.7/32', '203.0.113.7'] }
			]);
			expect(writes(again)).toEqual([]);

			// back to the shared one first, then its own goes
			const closing = requests.length;
			lingers = 2;
			await adapter.setPorts!(creds(), id, []);
			expect(writes(closing)).toEqual([`PATCH instances/${id}`, `DELETE firewalls/${made!.id}`]);
			expect(groupOf(id)).toBe('tramline-mesh');
			expect(names()).toEqual(['tramline-mesh', 'web']);
			const closed = requests.length;
			await adapter.setPorts!(creds(), id, []);
			expect(writes(closed)).toEqual([]);
			expect(history.every((open) => open.includes('udp/51820'))).toBe(true);
		});

		it('changes who can connect, and drops one port of several, in place', async () => {
			const id = await make();
			await adapter.setPorts!(creds(), id, [MAIL, IMAPS, ADMIN]);
			const [made] = own(id);
			history = [];
			await adapter.setPorts!(creds(), id, [
				MAIL,
				IMAPS,
				{ ...ADMIN, allow: ['203.0.113.7', '203.0.113.8'] }
			]);
			expect(openTo(id)).toEqual([
				'tcp/25',
				'tcp/9443 from 203.0.113.7/32',
				'tcp/9443 from 203.0.113.8/32',
				'tcp/993',
				'udp/51820'
			]);
			// the new address was let in before the old one was shut out
			expect(history[0]).toEqual(
				expect.arrayContaining([...ADMIN_OPEN, 'tcp/9443 from 203.0.113.8/32'])
			);
			expect(history.every((open) => open.includes('tcp/993'))).toBe(true);
			await adapter.setPorts!(creds(), id, [MAIL, ADMIN]);
			expect(openTo(id)).toEqual(['tcp/25', ...ADMIN_OPEN, 'udp/51820']);
			expect(own(id)).toEqual([made]);
			for (const open of history) {
				expect(open).toEqual(
					expect.arrayContaining(['udp/51820', 'tcp/25', 'tcp/9443 from 203.0.113.7/32'])
				);
			}
		});

		it('keeps edge ports and public ports apart, whichever comes first', async () => {
			const id = await make();
			await adapter.setEdge!(creds(), id, true);
			history = [];
			await adapter.setPorts!(creds(), id, [MAIL]);
			expect(openTo(id)).toEqual(['tcp/25', ...EDGE, 'udp/51820']);
			await adapter.setPorts!(creds(), id, [IMAPS]);
			expect(openTo(id)).toEqual([...EDGE, 'tcp/993', 'udp/51820']);
			await adapter.setPorts!(creds(), id, []);
			expect(groupOf(id)).toBe('tramline-edge');
			for (const open of history) expect(open).toEqual(expect.arrayContaining(EDGE));

			await adapter.setEdge!(creds(), id, false);
			await adapter.setPorts!(creds(), id, [MAIL, ADMIN]);
			history = [];
			await adapter.setEdge!(creds(), id, true);
			expect(openTo(id)).toEqual(['tcp/25', ...EDGE, ...ADMIN_OPEN, 'udp/51820'].sort());
			const again = requests.length;
			await adapter.setEdge!(creds(), id, true);
			expect(writes(again)).toEqual([]);
			await adapter.setEdge!(creds(), id, false);
			await adapter.setEdge!(creds(), id, false);
			expect(openTo(id)).toEqual(['tcp/25', ...ADMIN_OPEN, 'udp/51820']);
			for (const open of history) {
				expect(open).toEqual(expect.arrayContaining(['tcp/25', 'udp/51820']));
			}
			await adapter.setPorts!(creds(), id, []);
			expect(groupOf(id)).toBe('tramline-mesh');
			expect(names()).toEqual(['tramline-edge', 'tramline-mesh', 'web']);
		});

		it('finishes on the next try, whichever call failed', async () => {
			for (const faults of [failing, failingAfter]) {
				const id = await make(`mail-${seq}`);
				const fails = async (call: string, ports: MachinePort[]) => {
					faults.add(call);
					await expect(adapter.setPorts!(creds(), id, ports)).rejects.toThrow(
						/Internal server error/
					);
					expect(openTo(id)).toContain('udp/51820');
					await adapter.setPorts!(creds(), id, ports);
					expect(own(id)).toHaveLength(ports.length ? 1 : 0);
				};
				await fails('POST firewalls', [MAIL]);
				expect(openTo(id)).toEqual(['tcp/25', 'udp/51820']);
				await adapter.setPorts!(creds(), id, []);
				await fails(`POST firewalls/${nextId()}/rules`, [MAIL]);
				expect(openTo(id)).toEqual(['tcp/25', 'udp/51820']);
				await adapter.setPorts!(creds(), id, []);
				await fails(`PATCH instances/${id}`, [MAIL]);
				await fails(`POST firewalls/${own(id)[0]!.id}/rules`, [IMAPS]);
				expect(openTo(id)).toEqual(['tcp/993', 'udp/51820']);
				await fails(`DELETE firewalls/${own(id)[0]!.id}/rules/2`, [MAIL]);
				expect(openTo(id)).toEqual(['tcp/25', 'udp/51820']);
				await fails(`PATCH instances/${id}`, []);
				await adapter.setPorts!(creds(), id, [MAIL]);
				await fails(`DELETE firewalls/${own(id)[0]!.id}`, []);
				expect(openTo(id)).toEqual(['udp/51820']);
				expect(names()).toEqual(['tramline-mesh', 'web']);
			}
		});

		it('takes back what it added when a rule can’t be, and doesn’t mistake half an edge for one', async () => {
			const id = await make();
			await adapter.setPorts!(creds(), id, [MAIL]);
			const [made] = own(id);
			let posts = 0;
			const flaky = vultrAdapter({
				pollMs: 1,
				fetch: (async (input: string | URL, init: RequestInit = {}) => {
					const url = new URL(String(input));
					if (init.method === 'POST' && ++posts === 2) return apiError(500, 'oops');
					return handle(url, init);
				}) as typeof fetch
			});
			await expect(flaky.setEdge!(creds(), id, true)).rejects.toThrow('Vultr: oops');
			expect(openTo(id)).toEqual(['tcp/25', 'udp/51820']);

			// 80 is still open, because closing the edge ports failed half-way
			await adapter.setEdge!(creds(), id, true);
			const http = made!.rules.find((r) => r.port === '80')!;
			failing.add(`DELETE firewalls/${made!.id}/rules/${http.id}`);
			await expect(adapter.setEdge!(creds(), id, false)).rejects.toThrow(/Internal server error/);
			expect(openTo(id)).toEqual(['tcp/25', 'tcp/80', 'udp/51820']);
			await adapter.setPorts!(creds(), id, [MAIL]);
			expect(openTo(id)).toEqual(['tcp/25', 'udp/51820']);
		});

		it('leaves instances and groups alone that aren’t Tramline’s', async () => {
			const id = await make();
			const instance = instances.get(id)!;
			const mesh = instance.firewall_group_id;
			const before = requests.length;
			await expect(adapter.setPorts!(creds(), 'theirs', [MAIL])).rejects.toThrow(
				/theirs wasn't created by Tramline/
			);
			await expect(adapter.setPorts!(creds(), 'theirs', [])).rejects.toThrow(/left alone/);
			instance.firewall_group_id = 'their-group';
			for (const ports of [[MAIL], []]) {
				await expect(adapter.setPorts!(creds(), id, ports)).rejects.toThrow(
					/mail is in the firewall group web, which Tramline didn't add/
				);
			}
			// one with the name Tramline would use, but not its notes
			instance.firewall_group_id = mesh;
			const theirs = groups.get('their-group')!;
			theirs.description = portsGroup(id);
			await expect(adapter.setPorts!(creds(), id, [MAIL])).rejects.toThrow(
				/firewall group tramline-ports-\S+ wasn't created by Tramline/
			);
			await adapter.setPorts!(creds(), id, []);
			expect(writes(before)).toEqual([]);
			await adapter.destroyNode(creds(), id);
			expect(groups.get('their-group')).toBe(theirs);
			expect(instances.get('theirs')!.firewall_group_id).toBe('their-group');
		});

		it('says when ports need more than Vultr allows, before changing anything', async () => {
			const id = await make();
			const allow = (count: number, from = 0) =>
				Array.from({ length: count }, (_, i) => `203.0.113.${from + i}`);
			const before = requests.length;
			await expect(
				adapter.setPorts!(creds(), id, [MAIL, { port: 993, allow: allow(47) }])
			).rejects.toThrow(/need 51 rules, one for each port and address, .* holds 50\. .* on mail/);
			expect(writes(before)).toEqual([]);

			// the most there's room for, and it can still become an edge node
			await adapter.setPorts!(creds(), id, [MAIL, { port: 993, allow: allow(46) }]);
			await adapter.setEdge!(creds(), id, true);
			const [full] = own(id);
			expect(full!.rules).toHaveLength(50);

			// no room for the new addresses beside the old: it moves to a new group
			history = [];
			await adapter.setPorts!(creds(), id, [MAIL, { port: 993, allow: allow(46, 100) }]);
			expect(own(id)).toHaveLength(1);
			expect(own(id)[0]!.id).not.toBe(full!.id);
			expect(openTo(id)).toHaveLength(50);
			expect(openTo(id)).toContain('tcp/993 from 203.0.113.145/32');
			for (const open of history) {
				expect(open).toEqual(expect.arrayContaining(['udp/51820', 'tcp/25', ...EDGE]));
			}

			const second = await make('second');
			maxGroups = groups.size;
			await expect(adapter.setPorts!(creds(), second, [MAIL])).rejects.toThrow(
				/reached a Vultr limit: .*firewall group of its own/
			);
			expect(openTo(second)).toEqual(['udp/51820']);
		});

		it('puts an instance that has no group back in one, and says when a move takes too long', async () => {
			const id = await make();
			instances.get(id)!.firewall_group_id = '';
			await adapter.setPorts!(creds(), id, []);
			expect(openTo(id)).toEqual(['udp/51820']);

			await adapter.setPorts!(creds(), id, [MAIL]);
			lingers = Infinity;
			await expect(adapter.setPorts!(creds(), id, [])).rejects.toThrow(
				/hasn't moved mail to its new firewall group yet/
			);
			// its own stays while it's in it
			expect(openTo(id)).toEqual(['tcp/25', 'udp/51820']);
			lingers = 0;
			await adapter.setPorts!(creds(), id, []);
			expect(names()).toEqual(['tramline-mesh', 'web']);
		});

		it('has nothing to close on an instance that’s gone, and can’t open anything', async () => {
			await adapter.setPorts!(creds(), '424242', []);
			await expect(adapter.setPorts!(creds(), '424242', [MAIL])).rejects.toThrow(
				/There is no instance 424242/
			);
		});

		it('deletes the instance’s own group with it, once the instance is gone', async () => {
			const id = await make();
			await adapter.setPorts!(creds(), id, [MAIL]);
			const [made] = own(id);
			lingers = 2;
			const before = requests.length;
			await adapter.destroyNode(creds(), id);
			expect(writes(before)).toEqual([`DELETE instances/${id}`, `DELETE firewalls/${made!.id}`]);
			// never open to everything while it was going
			expect(history.flat()).not.toContain('everything');
			expect(names()).toEqual(['tramline-mesh', 'web']);
			await adapter.destroyNode(creds(), id);

			// one that takes too long, then one whose group wouldn't go
			const slow = await make('slow');
			await adapter.setPorts!(creds(), slow, [MAIL]);
			lingers = Infinity;
			await expect(adapter.destroyNode(creds(), slow)).rejects.toThrow(
				/still deleting slow, so its firewall group tramline-ports-\S+ is still there/
			);
			lingers = 0;
			failing.add(`DELETE firewalls/${own(slow)[0]!.id}`);
			await expect(adapter.destroyNode(creds(), slow)).rejects.toThrow(/Internal server error/);
			expect(instances.has(slow)).toBe(false);
			await adapter.destroyNode(creds(), slow);
			expect(names()).toEqual(['tramline-mesh', 'web']);
		});

		it('keeps an instance’s own group while someone else’s instance is in it', async () => {
			const id = await make();
			await adapter.setPorts!(creds(), id, [MAIL]);
			const [made] = own(id);
			instances.get('theirs')!.firewall_group_id = made!.id;
			await adapter.setPorts!(creds(), id, []);
			await adapter.destroyNode(creds(), id);
			expect(groups.has(made!.id)).toBe(true);
			expect(instances.get('theirs')!.firewall_group_id).toBe(made!.id);
		});

		it("doesn't use a group whose name Vultr shortened, as it couldn't be told later", async () => {
			const id = await make();
			const before = instances.get(id)!.firewall_group_id;
			maxDescription = 40;
			await expect(adapter.setPorts!(creds(), id, [MAIL])).rejects.toThrow(/shortened the name/);
			expect(own(id)).toEqual([]);
			expect([...groups.values()].every((g) => g.description.length < 40)).toBe(true);
			expect(instances.get(id)!.firewall_group_id).toBe(before);
		});
	});

	it('reports status as the instance boots, stops and is suspended', async () => {
		const node = await adapter.createNode(creds(), spec());
		const instance = instances.get(node.id)!;
		const statusOf = async (patch: Partial<FakeInstance>) => {
			Object.assign(instance, patch);
			return (await adapter.getNode(creds(), node.id))!.status;
		};
		instance.looks = -100;
		expect(await statusOf({ status: 'pending' })).toBe('provisioning');
		expect(await statusOf({ status: 'active', server_status: 'installingbooting' })).toBe(
			'provisioning'
		);
		expect(await statusOf({ status: 'active', server_status: 'ok', power_status: 'stopped' })).toBe(
			'stopped'
		);
		expect(await statusOf({ status: 'suspended', power_status: 'running' })).toBe('stopped');
		expect(await statusOf({ status: 'resizing' })).toBe('provisioning');
		expect(await statusOf({ status: 'weird' })).toBe('unknown');
	});

	it('names instances the way Vultr allows, and locks root in cloud-init', () => {
		expect(instanceName('vultr-node')).toBe('vultr-node');
		expect(instanceName('GPU_Box.1')).toBe('gpu-box-1');
		expect(instanceName('1st')).toBe('tl-1st');
		expect(instanceName('a'.repeat(70))).toHaveLength(63);
		expect(userData({ url: 'https://tramline.example.com', token: 't' })).toContain(
			'[passwd, --lock, root]'
		);
	});
});

// a real account: TRAMLINE_VULTR_API_KEY, and optionally _REGION and _OFFER
describe.skipIf(!process.env.TRAMLINE_VULTR_API_KEY)('Vultr adapter against Vultr', () => {
	it('passes the conformance suite', { timeout: 20 * 60_000 }, async () => {
		const steps = await conformance(vultrAdapter(), {
			credentials: creds({ apiKey: process.env.TRAMLINE_VULTR_API_KEY! }),
			region: process.env.TRAMLINE_VULTR_REGION ?? 'ewr',
			offer: process.env.TRAMLINE_VULTR_OFFER ?? 'vc2-1c-1gb',
			pollMs: 5_000
		});
		expect(steps).toContain('no orphans');
	});
});
