import { conformance, HOURS_PER_MONTH, type NodeSpec } from '@tramline/adapter-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { API, PAGE_SIZE } from './client';
import {
	EDGE_FIREWALL,
	IMAGE,
	linodeAdapter,
	linodeLabel,
	linodeUserData,
	LOCAL_PUBLIC_ADDRESS,
	MESH_FIREWALL,
	publicIpv4,
	TAG,
	type LinodeCredentials
} from './index';

/**
 * A fake Linode API v4: enough of regions, types, region availability,
 * transfer prices, Linodes and Cloud Firewalls. Lists come three to a page
 * whatever page size is asked for, so paging is exercised; `X-Filter` is
 * honoured for the fields the adapter filters on. Like Linode, a Linode is
 * in at most one enabled firewall, and deleting one takes it out of its
 * firewall.
 */

const TOKEN = 'a1'.repeat(32);
const PAGE = 3;

const creds = (overrides: Partial<LinodeCredentials> = {}): LinodeCredentials => ({
	token: TOKEN,
	...overrides
});

interface FakeLinode {
	id: number;
	label: string;
	region: string;
	type: string;
	status: string;
	tags: string[];
	ipv4: string[];
	firewalls: number[];
	body?: Record<string, unknown>;
}
interface FakeFirewall {
	id: number;
	label: string;
	status: string;
	tags: string[];
	rules: {
		inbound_policy: string;
		outbound_policy: string;
		inbound: Record<string, unknown>[];
		outbound: Record<string, unknown>[];
	};
}

let linodes: Map<number, FakeLinode>;
let firewalls: Map<number, FakeFirewall>;
let requests: string[];
/** Boots and reboots asked for: `<id> <action>`. */
let powerCalls: string[];
let readOnly: boolean;
/** What the next create does wrong. */
let createFault: null | 'server-error-after-create' | 'no-firewall' | 'no-ipv4' | 'linode-only';
let transferDown: boolean;
let seq: number;

const ALL = ['Linodes', 'Metadata', 'Cloud Firewall', 'Block Storage'];
const REGIONS = [
	{ id: 'us-east', label: 'Newark, NJ', status: 'ok', capabilities: ALL, site_type: 'core' },
	{ id: 'eu-central', label: 'Frankfurt, DE', status: 'ok', capabilities: ALL, site_type: 'core' },
	{ id: 'id-cgk', label: 'Jakarta, ID', status: 'ok', capabilities: ALL, site_type: 'core' },
	// no Metadata, so no cloud-init user data
	{
		id: 'xx-old',
		label: 'Old, XX',
		status: 'ok',
		capabilities: ['Linodes', 'Cloud Firewall'],
		site_type: 'core'
	},
	{ id: 'us-down', label: 'Down, US', status: 'outage', capabilities: ALL, site_type: 'core' },
	{
		id: 'us-edge-1',
		label: 'Distributed, US',
		status: 'ok',
		capabilities: ALL,
		site_type: 'distributed'
	},
	{
		id: 'xx-nofw',
		label: 'No firewall, XX',
		status: 'ok',
		capabilities: ['Linodes', 'Metadata'],
		site_type: 'core'
	},
	{ id: 'ap-south', label: 'Singapore, SG', status: 'ok', capabilities: ALL, site_type: 'core' }
];

const type = (
	id: string,
	cls: string,
	vcpus: number,
	memory: number,
	disk: number,
	transfer: number,
	hourly: number,
	monthly: number | null,
	extra: Record<string, unknown> = {}
) => ({
	id,
	label: id.toUpperCase(),
	class: cls,
	vcpus,
	memory,
	disk,
	transfer,
	network_out: 1000,
	gpus: 0,
	accelerated_devices: 0,
	price: { hourly, monthly },
	region_prices: [
		{ id: 'id-cgk', hourly: +(hourly * 1.2).toFixed(4), monthly: monthly && monthly * 1.2 }
	],
	successor: null,
	...extra
});

const TYPES = [
	type('g6-standard-16', 'standard', 16, 65536, 1310720, 20000, 0.576, 384),
	type('g6-nanode-1', 'nanode', 1, 1024, 25600, 1000, 0.0075, 5),
	type('g6-standard-2', 'standard', 2, 4096, 81920, 4000, 0.036, 24),
	// more than 16 vCPUs
	type('g6-standard-20', 'standard', 20, 98304, 1966080, 20000, 0.864, 576),
	// GPUs and accelerators are left out
	type('g2-gpu-rtx4000a1-s', 'gpu', 4, 16384, 524288, 0, 0.52, null, { gpus: 1 }),
	type('g1-accelerated-netint-vpu-t1u1-s', 'accelerated', 8, 16384, 204800, 0, 0.42, 280, {
		accelerated_devices: 1
	}),
	// no monthly cap and no transfer included
	type('g8-dedicated-4-2', 'dedicated', 2, 4096, 41984, 0, 0.07, null),
	// sold out in us-east
	type('g7-premium-2', 'premium', 2, 4096, 81920, 4000, 0.0645, 43),
	type('g6-standard-1', 'standard', 1, 2048, 51200, 2000, 0.018, 12)
];

const TRANSFER_PRICES = [
	{
		id: 'distributed_network_transfer',
		label: 'Distributed Network Transfer',
		price: { hourly: 0.01, monthly: null },
		region_prices: [],
		transfer: 0
	},
	{
		id: 'network_transfer',
		label: 'Network Transfer',
		price: { hourly: 0.005, monthly: null },
		region_prices: [{ id: 'id-cgk', hourly: 0.015, monthly: null }],
		transfer: 0
	}
];

function reset() {
	linodes = new Map();
	firewalls = new Map();
	requests = [];
	powerCalls = [];
	readOnly = false;
	createFault = null;
	transferDown = false;
	seq = 1000;
	// someone else's Linode on the same account
	linodes.set(1, {
		id: 1,
		label: 'theirs',
		region: 'us-east',
		type: 'g6-standard-1',
		status: 'running',
		tags: ['prod'],
		ipv4: ['203.0.113.9'],
		firewalls: []
	});
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const apiError = (status: number, reason: string, field?: string) =>
	json({ errors: [{ reason, ...(field ? { field } : {}) }] }, status);

function page<T>(url: URL, all: T[]) {
	const number = Number(url.searchParams.get('page') ?? 1);
	// Linode allows 25 to 500; the adapter asks for the most
	const size = Number(url.searchParams.get('page_size'));
	expect(size === PAGE_SIZE || size === 25).toBe(true);
	const items = all.slice((number - 1) * PAGE, number * PAGE);
	return json({
		data: items,
		page: number,
		pages: Math.max(1, Math.ceil(all.length / PAGE)),
		results: all.length
	});
}

/** Linode's X-Filter, as far as the adapter uses it: `{ field: value }`, tags by membership. */
function filtered<T extends object>(init: RequestInit, all: Iterable<T>) {
	const header = new Headers(init.headers).get('x-filter');
	const filter = header ? (JSON.parse(header) as Record<string, string>) : {};
	return [...all].filter((item) =>
		Object.entries(filter).every(([key, value]) => {
			const field = (item as Record<string, unknown>)[key];
			return Array.isArray(field) ? field.includes(value) : field === value;
		})
	);
}

const firewallView = (f: FakeFirewall) => ({ ...f, created: '2026-01-01T00:00:00' });
const linodeView = ({ firewalls: _f, body: _b, ...l }: FakeLinode) => l;

function attach(linode: FakeLinode, ids: number[]) {
	const enabled = ids.filter((id) => firewalls.get(id)?.status === 'enabled');
	if (enabled.length > 1) return 'A Linode can only be attached to one enabled firewall';
	linode.firewalls = ids;
	return null;
}

async function handle(url: URL, init: RequestInit): Promise<Response> {
	const method = init.method ?? 'GET';
	expect(url.href.startsWith(API)).toBe(true);
	const path = url.pathname.replace(/^\/v4\//, '');
	requests.push(`${method} ${path}`);
	// the public catalogue needs no token
	const isPublic =
		path === 'regions' ||
		path.startsWith('regions/') ||
		path === 'linode/types' ||
		path === 'network-transfer/prices';
	if (!isPublic && new Headers(init.headers).get('authorization') !== `Bearer ${TOKEN}`) {
		return apiError(401, 'Invalid Token');
	}
	if (readOnly && method !== 'GET') return apiError(403, 'Unauthorized');
	const body = init.body ? JSON.parse(String(init.body)) : null;
	let m: RegExpMatchArray | null;

	if (path === 'regions') return page(url, REGIONS);
	if ((m = path.match(/^regions\/([\w-]+)\/availability$/))) {
		return json(
			TYPES.map((t) => ({
				region: m![1],
				plan: t.id,
				available: !(m![1] === 'us-east' && t.id === 'g7-premium-2')
			}))
		);
	}
	if ((m = path.match(/^regions\/([\w-]+)$/))) {
		const region = REGIONS.find((r) => r.id === m![1]);
		return region ? json(region) : apiError(404, 'Not found');
	}
	if (path === 'linode/types') return page(url, TYPES);
	if (path === 'network-transfer/prices') {
		return transferDown ? apiError(503, 'Service unavailable') : page(url, TRANSFER_PRICES);
	}

	if (path === 'networking/firewalls') {
		if (method === 'GET') return page(url, filtered(init, firewalls.values()).map(firewallView));
		if ([...firewalls.values()].some((f) => f.label === body.label)) {
			return apiError(400, 'Label must be unique among your Cloud Firewalls', 'label');
		}
		expect(body.rules.inbound_policy).toBe('DROP');
		const firewall: FakeFirewall = {
			id: ++seq,
			label: body.label,
			status: 'enabled',
			tags: body.tags ?? [],
			rules: { outbound: [], ...body.rules }
		};
		firewalls.set(firewall.id, firewall);
		return json(firewallView(firewall));
	}
	if ((m = path.match(/^networking\/firewalls\/(\d+)\/rules$/))) {
		const firewall = firewalls.get(Number(m[1]))!;
		firewall.rules = body;
		return json(firewall.rules);
	}

	if (path === 'linode/instances' && method === 'GET') {
		return page(url, filtered(init, linodes.values()).map(linodeView));
	}
	if (path === 'linode/instances') {
		if ([...linodes.values()].some((l) => l.label === body.label)) {
			return apiError(400, 'Label must be unique among your Linodes', 'label');
		}
		if (createFault === 'linode-only') {
			createFault = null;
			return apiError(
				400,
				'Your account settings only allow Linode interfaces',
				'interface_generation'
			);
		}
		const region = REGIONS.find((r) => r.id === body.region)!;
		if (!region.capabilities.includes('Metadata')) {
			return apiError(400, 'Metadata is not supported in this region', 'metadata');
		}
		expect(body.root_pass.length).toBeGreaterThanOrEqual(7);
		expect(body.root_pass.length).toBeLessThanOrEqual(128);
		expect(firewalls.has(body.firewall_id)).toBe(true);
		const id = ++seq;
		const linode: FakeLinode = {
			id,
			label: body.label,
			region: body.region,
			type: body.type,
			status: 'provisioning',
			tags: body.tags ?? [],
			ipv4: createFault === 'no-ipv4' ? [] : [`198.51.100.${id % 250}`],
			firewalls: createFault === 'no-firewall' ? [] : [body.firewall_id],
			body
		};
		linodes.set(id, linode);
		const fault = createFault;
		createFault = null;
		if (fault === 'server-error-after-create') return apiError(500, 'Internal server error');
		return json(linodeView(linode));
	}
	if ((m = path.match(/^linode\/instances\/(\d+)\/firewalls$/))) {
		const linode = linodes.get(Number(m[1]));
		if (!linode) return apiError(404, 'Not found');
		if (method === 'PUT') {
			const problem = attach(linode, body.firewall_ids);
			if (problem) return apiError(400, problem, 'firewall_ids');
			const data = linode.firewalls.map((id) => firewallView(firewalls.get(id)!));
			return json({ data, page: 1, pages: 1, results: data.length });
		}
		return page(
			url,
			linode.firewalls.map((id) => firewallView(firewalls.get(id)!))
		);
	}
	if ((m = path.match(/^linode\/instances\/(\d+)\/disks$/)) && method === 'GET') {
		const linode = linodes.get(Number(m[1]));
		if (!linode) return apiError(404, 'Not found');
		// one disk filling the type it was created as
		const size = TYPES.find((t) => t.id === (linode.body?.type ?? linode.type))?.disk ?? 0;
		return page(url, [{ id: 1, label: 'boot', size }]);
	}
	if ((m = path.match(/^linode\/instances\/(\d+)\/resize$/)) && method === 'POST') {
		const linode = linodes.get(Number(m[1]));
		if (!linode) return apiError(404, 'Not found');
		expect(body.allow_auto_disk_resize).toBe(false);
		powerCalls.push(`${linode.id} resize ${body.type}`);
		Object.assign(linode, { type: body.type, status: 'resizing' });
		return json({});
	}
	if ((m = path.match(/^linode\/instances\/(\d+)\/(reboot|boot)$/)) && method === 'POST') {
		const linode = linodes.get(Number(m[1]));
		if (!linode) return apiError(404, 'Not found');
		powerCalls.push(`${linode.id} ${m[2]}`);
		linode.status = 'rebooting';
		return json({});
	}
	if ((m = path.match(/^linode\/instances\/(\d+)$/))) {
		const linode = linodes.get(Number(m[1]));
		if (!linode) return apiError(404, 'Not found');
		if (method === 'GET') return json(linodeView(linode));
		if (method === 'DELETE') {
			linodes.delete(linode.id);
			return json({});
		}
	}
	return apiError(404, `No fake for ${method} ${path}`);
}

const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) =>
	handle(new URL(String(input)), init)) as typeof fetch;

const adapter = linodeAdapter({ fetch: fetcher });

const spec = (overrides: Partial<NodeSpec> = {}): NodeSpec => ({
	name: 'linode-node',
	region: 'us-east',
	offer: 'g6-nanode-1',
	install: {
		url: 'https://tramline.example.com',
		token: 'tljoin_abc',
		command: 'curl … | sudo sh'
	},
	userData: '#cloud-config',
	seedUrl: 'https://tramline.example.com/api/agent/v1/seed/x/',
	...overrides
});

const firewall = (label: string) => [...firewalls.values()].find((f) => f.label === label);
const writes = (from: number) => requests.slice(from).filter((r) => !r.startsWith('GET'));
const ours = () => [...linodes.values()].filter((l) => l.tags.includes(TAG));

beforeEach(reset);

describe('Linode adapter', () => {
	it('passes the conformance suite', async () => {
		const steps = await conformance(adapter, {
			credentials: creds(),
			invalidCredentials: creds({ token: 'wrong' }),
			region: 'us-east',
			offer: 'g6-nanode-1',
			pollMs: 1
		});
		expect(steps).toContain('setEdge');
		expect(steps).toContain('no orphans');
		// only someone else's Linode and the two firewalls are left
		expect([...linodes.keys()]).toEqual([1]);
		expect([...firewalls.values()].map((f) => f.label).sort()).toEqual([
			EDGE_FIREWALL,
			MESH_FIREWALL
		]);
	});

	it('checks the token is there', () => {
		const schema = adapter.credentials;
		expect(schema.safeParse(creds({ token: '  ' })).success).toBe(false);
		expect(schema.safeParse(creds({ token: 'a b' })).success).toBe(false);
		expect(schema.parse({ token: ` ${TOKEN} ` })).toEqual({ token: TOKEN });
	});

	it('explains a wrong token, a read-only one, and a firewall name that is taken', async () => {
		await expect(adapter.validate(creds({ token: 'wrong' }))).rejects.toThrow(
			/rejected the personal access token/
		);
		await adapter.validate(creds());
		firewalls.set(5, {
			id: 5,
			label: EDGE_FIREWALL,
			status: 'enabled',
			tags: [],
			rules: { inbound_policy: 'ACCEPT', outbound_policy: 'ACCEPT', inbound: [], outbound: [] }
		});
		await expect(adapter.validate(creds())).rejects.toThrow(/tramline-edge that Tramline didn't/);
		firewalls.clear();
		readOnly = true;
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/Read\/Write for Linodes and Firewalls/
		);
	});

	it('lists regions over every page, only those with Metadata and Cloud Firewalls that are up', async () => {
		const regions = await adapter.listRegions(creds());
		expect(regions).toEqual([
			{ id: 'ap-south', name: 'ap-south (Singapore, SG)' },
			{ id: 'eu-central', name: 'eu-central (Frankfurt, DE)' },
			{ id: 'id-cgk', name: 'id-cgk (Jakarta, ID)' },
			{ id: 'us-east', name: 'us-east (Newark, NJ)' }
		]);
		// eight regions, three a page
		expect(requests.filter((r) => r === 'GET regions')).toHaveLength(3);
	});

	it('refuses a region without the Metadata service', async () => {
		await expect(adapter.listOffers(creds(), 'xx-old')).rejects.toThrow(/Metadata/);
		await expect(adapter.createNode(creds(), spec({ region: 'xx-old' }))).rejects.toThrow(
			/Metadata/
		);
		await expect(adapter.listOffers(creds(), 'nowhere')).rejects.toThrow(/no Linode region/);
		expect(ours()).toEqual([]);
	});

	it('offers sizes up to 16 vCPUs over every page, with capped hourly prices and included transfer', async () => {
		const offers = await adapter.listOffers(creds(), 'us-east');
		// nine types, three a page
		expect(requests.filter((r) => r === 'GET linode/types')).toHaveLength(3);
		expect(offers.map((o) => o.id)).toEqual([
			'g6-nanode-1',
			'g6-standard-1',
			'g6-standard-2',
			'g8-dedicated-4-2',
			'g6-standard-16'
		]);
		const nanode = offers[0]!;
		expect(nanode).toEqual({
			id: 'g6-nanode-1',
			region: 'us-east',
			name: 'G6-NANODE-1',
			vcpus: 1,
			memoryMb: 1024,
			diskGb: 25,
			arch: 'amd64',
			gpu: null,
			// $0.0075 an hour, but never more than $5 a month
			hourly: Math.round((5 / HOURS_PER_MONTH) * 1e6) / 1e6,
			spotHourly: null,
			egressPerGb: 0.005,
			includedEgressGb: 1000
		});
		expect(nanode.hourly!).toBeLessThan(0.0075);
		// no monthly cap: the hourly price as it is; no transfer included
		const g8 = offers.find((o) => o.id === 'g8-dedicated-4-2')!;
		expect(g8.hourly).toBe(0.07);
		expect(g8.includedEgressGb).toBeNull();
		expect(g8.diskGb).toBe(41);
	});

	it('prices sizes with the region’s own prices and transfer rate where it has them', async () => {
		const offers = await adapter.listOffers(creds(), 'id-cgk');
		const nanode = offers.find((o) => o.id === 'g6-nanode-1')!;
		// $0.009 an hour, capped at $6 a month
		expect(nanode.hourly).toBe(Math.round((6 / HOURS_PER_MONTH) * 1e6) / 1e6);
		expect(nanode.egressPerGb).toBe(0.015);
		expect(nanode.includedEgressGb).toBe(1000);
		// sold out only in us-east
		expect(offers.map((o) => o.id)).toContain('g7-premium-2');
	});

	it('lists sizes without a transfer rate when it can’t be had', async () => {
		transferDown = true;
		const offers = await adapter.listOffers(creds(), 'us-east');
		expect(offers.length).toBeGreaterThan(0);
		expect(offers.every((o) => o.egressPerGb === null)).toBe(true);
	});

	it('creates a tagged Linode behind the mesh firewall, with cloud-init and no usable password', async () => {
		const node = await adapter.createNode(creds(), spec({ name: 'Web Node 1' }));
		const linode = linodes.get(Number(node.id))!;
		expect(node).toEqual({
			id: String(linode.id),
			name: 'web-node-1',
			region: 'us-east',
			status: 'provisioning',
			address: linode.ipv4[0],
			instructions: null
		});
		const body = linode.body!;
		expect(body).toMatchObject({
			label: 'web-node-1',
			region: 'us-east',
			type: 'g6-nanode-1',
			image: IMAGE,
			tags: [TAG],
			interface_generation: 'legacy_config',
			private_ip: false,
			booted: true,
			firewall_id: firewall(MESH_FIREWALL)!.id
		});
		// a long random password, different each time, never handed back
		const password = body.root_pass as string;
		expect(password.length).toBeGreaterThanOrEqual(40);
		expect(JSON.stringify(node)).not.toContain(password);
		const second = await adapter.createNode(creds(), spec({ name: 'web-node-2' }));
		expect(linodes.get(Number(second.id))!.body!.root_pass).not.toBe(password);
		// a key nobody holds the private half of
		const [key] = body.authorized_keys as string[];
		expect(key).toMatch(/^ssh-ed25519 \S+ tramline-no-login$/);
		// cloud-init through Metadata, base64
		const userData = Buffer.from(
			(body.metadata as { user_data: string }).user_data,
			'base64'
		).toString();
		expect(userData).toBe(
			linodeUserData({ url: 'https://tramline.example.com', token: 'tljoin_abc' })
		);
		expect(userData.startsWith('#cloud-config\nssh_pwauth: false\n')).toBe(true);
		expect(userData).toContain("runcmd:\n  - [sh, -c, 'passwd --lock root || true']\n");
		expect(userData).toContain('tljoin_abc');
		expect(userData).toContain('--endpoint "${ADDRESS}:51820"');
		expect(userData).toContain("ip -4 -o route get 1.1.1.1 | sed -n 's/.* src");
		// the mesh firewall: UDP 51820 in, nothing else
		expect(firewall(MESH_FIREWALL)).toMatchObject({
			tags: [TAG],
			rules: {
				inbound_policy: 'DROP',
				outbound_policy: 'ACCEPT',
				inbound: [{ action: 'ACCEPT', protocol: 'UDP', ports: '51820' }]
			}
		});
	});

	it('names Linodes within Linode’s label rules', () => {
		expect(linodeLabel('Web Node 1')).toBe('web-node-1');
		expect(linodeLabel('9lives')).toBe('tl-9lives');
		expect(linodeLabel('ab')).toBe('tl-ab');
		expect(linodeLabel('a__b..c--d')).toBe('a-b-c-d');
		expect(linodeLabel('!!!')).toBe('tramline-node');
		expect(linodeLabel('a'.repeat(70))).toHaveLength(64);
		const label = /^[a-zA-Z]((?!--|__|\.\.)[a-zA-Z0-9-_.])+$/;
		for (const name of ['x', 'Web Node 1', '9', 'a'.repeat(70), '-a-', 'ñandú']) {
			const result = linodeLabel(name);
			expect(result).toMatch(label);
			expect(result.length).toBeGreaterThanOrEqual(3);
			expect(result).toMatch(/[a-z0-9]$/);
		}
	});

	it('finds the public IPv4 among a Linode’s addresses', () => {
		expect(publicIpv4({ ipv4: ['192.168.130.4', '198.51.100.7'] })).toBe('198.51.100.7');
		expect(publicIpv4({ ipv4: ['2001:db8::1'] })).toBeNull();
		expect(publicIpv4({})).toBeNull();
		expect(LOCAL_PUBLIC_ADDRESS).toContain('route get');
	});

	it('removes the Linode when Linode answers with an error after making it', async () => {
		createFault = 'server-error-after-create';
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/Internal server error/);
		expect(ours()).toEqual([]);
		expect(writes(0)).toContain(`DELETE linode/instances/${seq}`);
	});

	it('removes a Linode that ends up outside the mesh firewall, or without IPv4', async () => {
		createFault = 'no-firewall';
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/behind the tramline-mesh firewall, so it was deleted/
		);
		expect(ours()).toEqual([]);
		createFault = 'no-ipv4';
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/no public IPv4/);
		expect(ours()).toEqual([]);
	});

	it('explains an account that only allows Linode interfaces', async () => {
		createFault = 'linode-only';
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/configuration-profile interfaces/
		);
		expect(ours()).toEqual([]);
	});

	it('won’t reuse a label, and only lists and destroys Linodes it created', async () => {
		const node = await adapter.createNode(creds(), spec());
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/already has a Linode called linode-node/
		);
		expect((await adapter.listNodes(creds())).map((n) => n.id)).toEqual([node.id]);
		expect(await adapter.getNode(creds(), '1')).toBeNull();
		const before = requests.length;
		await expect(adapter.destroyNode(creds(), '1')).rejects.toThrow(/wasn't created by Tramline/);
		await expect(adapter.setEdge!(creds(), '1', true)).rejects.toThrow(
			/wasn't created by Tramline/
		);
		expect(writes(before)).toEqual([]);
		expect(linodes.has(1)).toBe(true);
		await expect(adapter.getNode(creds(), 'not-an-id')).rejects.toThrow(/isn't a Linode ID/);
		// gone already: fine
		await adapter.destroyNode(creds(), node.id);
		await adapter.destroyNode(creds(), node.id);
		expect(await adapter.getNode(creds(), node.id)).toBeNull();
	});

	it('resizes Linodes it created, keeping their disks, to a type they fit', async () => {
		const node = await adapter.createNode(creds(), spec());
		await adapter.resize!(creds(), node.id, 'g6-standard-2');
		expect(powerCalls).toEqual([`${node.id} resize g6-standard-2`]);
		expect(linodes.get(Number(node.id))!.type).toBe('g6-standard-2');

		powerCalls = [];
		await expect(adapter.resize!(creds(), node.id, 'g6-huge')).rejects.toThrow(/no size g6-huge/);
		const big = await adapter.createNode(creds(), spec({ name: 'big', offer: 'g6-standard-2' }));
		await expect(adapter.resize!(creds(), big.id, 'g6-nanode-1')).rejects.toThrow(/can't hold/);
		expect(powerCalls).toEqual([]);
	});

	it('reboots Linodes it created, and boots one that is offline', async () => {
		const node = await adapter.createNode(creds(), spec());
		const linode = linodes.get(Number(node.id))!;
		linode.status = 'running';
		await adapter.restart!(creds(), node.id);
		linode.status = 'offline';
		await adapter.restart!(creds(), node.id);
		expect(powerCalls).toEqual([`${node.id} reboot`, `${node.id} boot`]);

		await expect(adapter.restart!(creds(), '1')).rejects.toThrow(/wasn't created by Tramline/);
		await expect(adapter.restart!(creds(), '999999')).rejects.toThrow(/There is no Linode/);
		expect(powerCalls).toHaveLength(2);
	});

	it('reports a Linode’s status and address', async () => {
		const node = await adapter.createNode(creds(), spec());
		const linode = linodes.get(Number(node.id))!;
		const statusOf = async (status: string) => {
			linode.status = status;
			return (await adapter.getNode(creds(), node.id))!.status;
		};
		expect(await statusOf('running')).toBe('running');
		expect(await statusOf('booting')).toBe('provisioning');
		expect(await statusOf('offline')).toBe('stopped');
		expect(await statusOf('billing_suspension')).toBe('error');
		expect(await statusOf('something-new')).toBe('unknown');
		expect((await adapter.getNode(creds(), node.id))!.address).toBe(linode.ipv4[0]);
	});

	it('moves an edge node into the edge firewall and back in one call each', async () => {
		const node = await adapter.createNode(creds(), spec());
		const linode = linodes.get(Number(node.id))!;
		const mesh = firewall(MESH_FIREWALL)!.id;

		const before = requests.length;
		await adapter.setEdge!(creds(), node.id, true);
		const edge = firewall(EDGE_FIREWALL)!;
		expect(edge).toMatchObject({
			tags: [TAG],
			rules: {
				inbound_policy: 'DROP',
				inbound: [
					{ protocol: 'UDP', ports: '51820' },
					{ protocol: 'TCP', ports: '80, 443' }
				]
			}
		});
		expect(linode.firewalls).toEqual([edge.id]);
		expect(writes(before)).toEqual([
			'POST networking/firewalls',
			`PUT linode/instances/${linode.id}/firewalls`
		]);

		// already open: nothing changes
		const again = requests.length;
		await adapter.setEdge!(creds(), node.id, true);
		expect(writes(again)).toEqual([]);

		await adapter.setEdge!(creds(), node.id, false);
		expect(linode.firewalls).toEqual([mesh]);
		const closed = requests.length;
		await adapter.setEdge!(creds(), node.id, false);
		expect(writes(closed)).toEqual([]);

		// a Linode that's gone has nothing open
		await adapter.destroyNode(creds(), node.id);
		await adapter.setEdge!(creds(), node.id, false);
		await expect(adapter.setEdge!(creds(), node.id, true)).rejects.toThrow(/no Linode/);
	});

	it('leaves a Linode alone that someone put behind their own firewall', async () => {
		const node = await adapter.createNode(creds(), spec());
		firewalls.set(7, {
			id: 7,
			label: 'office',
			status: 'enabled',
			tags: [],
			rules: { inbound_policy: 'DROP', outbound_policy: 'ACCEPT', inbound: [], outbound: [] }
		});
		linodes.get(Number(node.id))!.firewalls = [7];
		const before = requests.length;
		await expect(adapter.setEdge!(creds(), node.id, true)).rejects.toThrow(
			/behind the firewall office, which Tramline didn't add/
		);
		expect(writes(before)).toEqual([]);
		expect(linodes.get(Number(node.id))!.firewalls).toEqual([7]);
	});

	it('only uses firewalls it made, and adds its rules back when they’re missing', async () => {
		firewalls.set(5, {
			id: 5,
			label: MESH_FIREWALL,
			status: 'enabled',
			tags: [],
			rules: { inbound_policy: 'ACCEPT', outbound_policy: 'ACCEPT', inbound: [], outbound: [] }
		});
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/tramline-mesh wasn't created by Tramline/
		);
		expect(firewalls.get(5)!.rules.inbound).toEqual([]);
		expect(ours()).toEqual([]);

		// ours, but disabled
		firewalls.get(5)!.tags = [TAG];
		firewalls.get(5)!.status = 'disabled';
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/is disabled/);

		// ours, with someone's SSH rule and without the mesh rule
		const ssh = { action: 'ACCEPT', protocol: 'TCP', ports: '22', label: 'ssh' };
		firewalls.get(5)!.status = 'enabled';
		firewalls.get(5)!.rules = {
			inbound_policy: 'DROP',
			outbound_policy: 'ACCEPT',
			inbound: [ssh],
			outbound: []
		};
		await adapter.createNode(creds(), spec());
		expect(firewalls.get(5)!.rules.inbound).toEqual([
			ssh,
			expect.objectContaining({ protocol: 'UDP', ports: '51820' })
		]);
	});

	it('uses the firewall another create made at the same time', async () => {
		let raced = false;
		const racing = linodeAdapter({
			fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
				const url = new URL(String(input));
				if (!raced && init.method === 'POST' && url.pathname === '/v4/networking/firewalls') {
					raced = true;
					await handle(url, init);
				}
				return handle(url, init);
			}) as typeof fetch
		});
		const node = await racing.createNode(creds(), spec());
		expect([...firewalls.values()].filter((f) => f.label === MESH_FIREWALL)).toHaveLength(1);
		expect(linodes.get(Number(node.id))!.firewalls).toEqual([firewall(MESH_FIREWALL)!.id]);
	});

	it('explains rate limits and an unreachable API', async () => {
		const limited = linodeAdapter({
			fetch: (async () =>
				Response.json({ errors: [{ reason: 'Too many' }] }, { status: 429 })) as typeof fetch
		});
		await expect(limited.listNodes(creds())).rejects.toThrow(/rate limit/);
		const down = linodeAdapter({
			fetch: (async () => {
				throw new Error('getaddrinfo ENOTFOUND');
			}) as typeof fetch
		});
		await expect(down.listNodes(creds())).rejects.toThrow(/Couldn’t reach Linode/);
	});
});

// a real account: TRAMLINE_LINODE_TOKEN, and optionally _REGION and _OFFER
describe.skipIf(!process.env.TRAMLINE_LINODE_TOKEN)('Linode adapter against Linode', () => {
	it('passes the conformance suite', { timeout: 20 * 60_000 }, async () => {
		const steps = await conformance(linodeAdapter(), {
			credentials: creds({ token: process.env.TRAMLINE_LINODE_TOKEN! }),
			region: process.env.TRAMLINE_LINODE_REGION ?? 'us-east',
			offer: process.env.TRAMLINE_LINODE_OFFER ?? 'g6-nanode-1',
			pollMs: 5_000
		});
		expect(steps).toContain('no orphans');
	});
});
