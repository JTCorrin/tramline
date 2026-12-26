import { conformance, portSources, type NodeSpec } from '@tramline/adapter-sdk';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BILLING, COMPUTE } from './client';
import {
	gcpAdapter,
	instanceName,
	METADATA_ADDRESS,
	PRICES_RETRY_MS,
	PRICES_TTL_MS,
	type GcpCredentials,
	type GcpOptions
} from './index';
import { portsTag } from './firewall';
import { addSku, money, PREMIUM_EGRESS_PER_GB, priceOf, type RateTable, type Sku } from './prices';

/**
 * A fake Google Cloud: the OAuth token endpoint (which checks the JWT's
 * signature against the key's public half), enough of Compute Engine, and
 * the Cloud Billing catalog. Operations report RUNNING once before DONE, so
 * waiting is exercised.
 */

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (k: typeof keys) => k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const EMAIL = 'tramline@lab-123.iam.gserviceaccount.com';

const keyJson = (privateKey = pem(keys), email = EMAIL) =>
	JSON.stringify({
		type: 'service_account',
		project_id: 'lab-123',
		private_key_id: 'abc',
		private_key: privateKey,
		client_email: email,
		token_uri: 'https://oauth2.googleapis.com/token'
	});

const creds = (overrides: Partial<GcpCredentials> = {}): GcpCredentials => ({
	serviceAccountKey: keyJson(),
	network: 'default',
	image: 'projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64',
	diskGb: 20,
	openMeshPort: true,
	...overrides
});

interface Vm {
	name: string;
	zone: string;
	status: string;
	labels?: Record<string, string>;
	tags?: { items: string[]; fingerprint: string };
	body?: Record<string, unknown>;
	networkInterfaces?: unknown[];
	disks?: { boot: boolean; source: string; diskSizeGb: string }[];
	machineType?: string;
}

let vms: Vm[];
let firewalls: Map<string, Record<string, unknown>>;
/** Fails a request, given as `POST global/firewalls`, before Google does it. */
let fail: ((request: string) => Response | null) | null;
/** Runs after each change to a firewall rule, to look at what's open then. */
let onChange: (() => void) | null;
let operations: Map<string, { polls: number; error?: { code: string; message: string } }>;
let requests: string[];
let tokenRequests: number;
let exhausted: Set<string>;
let forbidFirewalls: boolean;
let apiDisabled: boolean;
let staleTags: boolean;
/** VMs reset (restarted), by name. */
let resets: string[];
let catalog: Sku[][];
let catalogRequests: URL[];
/** Replaces the catalog's answer, e.g. with an error or junk. */
let catalogResponse: (() => Promise<Response>) | null;

function reset() {
	vms = [
		{
			name: 'someone-elses-vm',
			zone: `${COMPUTE}projects/lab-123/zones/us-central1-a`,
			status: 'RUNNING',
			tags: { items: ['web'], fingerprint: 'fp-0' }
		}
	];
	firewalls = new Map();
	fail = null;
	onChange = null;
	operations = new Map();
	requests = [];
	tokenRequests = 0;
	exhausted = new Set();
	forbidFirewalls = false;
	apiDisabled = false;
	staleTags = false;
	resets = [];
	catalog = CATALOG;
	catalogRequests = [];
	catalogResponse = null;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const googleError = (status: number, message: string, reason: string) =>
	json({ error: { code: status, message, errors: [{ reason, message }] } }, status);

let opSeq = 0;
function operation(zone: string | null, error?: { code: string; message: string }) {
	const name = `operation-${++opSeq}`;
	operations.set(name, { polls: 0, error });
	return json({
		name,
		status: 'RUNNING',
		...(zone ? { zone: `${COMPUTE}projects/lab-123/zones/${zone}` } : {})
	});
}

const ZONES: Record<string, string[]> = {
	'us-central1': ['us-central1-c', 'us-central1-a', 'us-central1-b'],
	'europe-west2': ['europe-west2-a']
};

const MACHINE_TYPES = [
	{ name: 'e2-standard-2', guestCpus: 2, memoryMb: 8192 },
	{ name: 'n2-standard-4', guestCpus: 4, memoryMb: 16_384 },
	{ name: 'n2d-standard-2', guestCpus: 2, memoryMb: 8192 },
	{ name: 'c4-standard-2', guestCpus: 2, memoryMb: 7680 },
	{ name: 'e2-micro', guestCpus: 2, memoryMb: 1024 },
	{ name: 'n2-standard-32', guestCpus: 32, memoryMb: 131_072 },
	{ name: 'a2-highgpu-1g', guestCpus: 12, memoryMb: 87_040 },
	{ name: 'm1-ultramem-40', guestCpus: 40, memoryMb: 980_000 },
	{ name: 'n1-standard-1', guestCpus: 1, memoryMb: 3840, deprecated: { state: 'DEPRECATED' } },
	{ name: 'e2-medium', guestCpus: 2, memoryMb: 4096 }
];

/** A Compute Engine machine SKU, shaped as the catalog sends it. */
const sku = (
	description: string,
	regions: string[],
	price: { units?: string; nanos: number },
	{ usageType = 'OnDemand', usageUnit = description.includes(' Ram ') ? 'GiBy.h' : 'h' } = {}
): Sku => ({
	description,
	category: { resourceFamily: 'Compute', usageType },
	serviceRegions: regions,
	pricingInfo: [
		{
			pricingExpression: {
				usageUnit,
				tieredRates: [
					{ unitPrice: { currencyCode: 'USD', units: price.units ?? '0', nanos: price.nanos } }
				]
			}
		}
	]
});

const AMERICAS = ['us-central1', 'us-east1', 'us-west1'];
const E2_CORE = 0.021811;
const E2_RAM = 0.002923;
const N2_CORE = 0.031611;
const N2_RAM = 0.004237;

/** Two pages, with each family's core and RAM rates on different pages. */
const CATALOG: Sku[][] = [
	[
		sku('E2 Instance Core running in Americas', AMERICAS, { nanos: 21_811_000 }),
		sku('E2 Instance Core running in London', ['europe-west2'], { nanos: 28_103_000 }),
		sku('N2 Instance Core running in Americas', AMERICAS, { nanos: 31_611_000 }),
		sku('N2D AMD Instance Core running in Americas', AMERICAS, { nanos: 27_502_000 }),
		// none of these price a predefined machine, and would spoil the N2 rates if matched
		sku(
			'Commitment v1: N2 Cpu in Americas for 1 Year',
			AMERICAS,
			{ nanos: 19_915_000 },
			{
				usageType: 'Commit1Yr'
			}
		),
		sku(
			'N2 Instance Core running in Americas',
			AMERICAS,
			{ nanos: 19_915_000 },
			{
				usageType: 'Commit1Yr'
			}
		),
		sku('N2 Custom Instance Core running in Americas', AMERICAS, { nanos: 33_191_000 }),
		sku('N2 Sole Tenancy Instance Core running in Americas', AMERICAS, { nanos: 34_772_000 }),
		sku(
			'Spot Preemptible E2 Instance Core running in Americas',
			AMERICAS,
			{ nanos: 6_543_000 },
			{
				usageType: 'Preemptible'
			}
		),
		{
			description: 'Network Internet Egress from Americas to Americas',
			category: { resourceFamily: 'Network', usageType: 'OnDemand' },
			serviceRegions: AMERICAS,
			pricingInfo: [{ pricingExpression: { usageUnit: 'GiBy', tieredRates: [] } }]
		}
	],
	[
		sku('E2 Instance Ram running in Americas', AMERICAS, { nanos: 2_923_000 }),
		sku('E2 Instance Ram running in London', ['europe-west2'], { nanos: 3_766_000 }),
		sku('N2 Instance Ram running in Americas', AMERICAS, { nanos: 4_237_000 }),
		sku('N2 Custom Extended Instance Ram running in Americas', AMERICAS, { nanos: 9_550_000 }),
		sku('N2 Custom Instance Ram running in Americas', AMERICAS, { nanos: 4_449_000 }),
		sku(
			'Spot Preemptible E2 Instance Ram running in Americas',
			AMERICAS,
			{ nanos: 877_000 },
			{
				usageType: 'Preemptible'
			}
		)
		// no N2D RAM rate, so n2d can't be priced; no C4 SKUs at all
	]
];

function catalogPage(url: URL) {
	catalogRequests.push(url);
	if (catalogResponse) return catalogResponse();
	expect(url.pathname).toBe('/v1/services/6F81-5844-456A/skus');
	expect(url.searchParams.get('currencyCode')).toBe('USD');
	expect(url.searchParams.get('pageSize')).toBe('5000');
	const page = Number(url.searchParams.get('pageToken')?.replace('page-', '') ?? 0);
	return Promise.resolve(
		json({
			skus: catalog[page] ?? [],
			...(page + 1 < catalog.length ? { nextPageToken: `page-${page + 1}` } : {})
		})
	);
}

/** Google's answer when the Cloud Billing API is off in the project. */
const billingDisabled = async () =>
	json(
		{
			error: {
				code: 403,
				message:
					'Cloud Billing API has not been used in project 123 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/cloudbilling.googleapis.com/overview?project=123 then retry.',
				status: 'PERMISSION_DENIED',
				details: [
					{
						'@type': 'type.googleapis.com/google.rpc.ErrorInfo',
						reason: 'SERVICE_DISABLED',
						domain: 'googleapis.com',
						metadata: { service: 'cloudbilling.googleapis.com', consumer: 'projects/123' }
					}
				]
			}
		},
		403
	);

async function handle(url: URL, init: RequestInit): Promise<Response> {
	const method = init.method ?? 'GET';
	if (url.href === 'https://oauth2.googleapis.com/token') {
		tokenRequests++;
		const assertion = new URLSearchParams(String(init.body)).get('assertion')!;
		const [header, claims, signature] = assertion.split('.');
		const valid = createVerify('RSA-SHA256')
			.update(`${header}.${claims}`)
			.verify(keys.publicKey, signature!, 'base64url');
		const payload = JSON.parse(Buffer.from(claims!, 'base64url').toString());
		if (
			!valid ||
			payload.iss !== EMAIL ||
			payload.scope !==
				'https://www.googleapis.com/auth/compute https://www.googleapis.com/auth/cloud-billing.readonly'
		) {
			return json({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400);
		}
		return json({ access_token: 'ya29.fake', expires_in: 3599, token_type: 'Bearer' });
	}
	expect(new Headers(init.headers).get('authorization')).toBe('Bearer ya29.fake');
	if (url.href.startsWith(BILLING)) return catalogPage(url);
	const prefix = `${COMPUTE}projects/lab-123/`;
	expect(url.href.startsWith(prefix)).toBe(true);
	const path = url.pathname.replace('/compute/v1/projects/lab-123/', '');
	requests.push(`${method} ${path}`);
	if (apiDisabled) {
		return googleError(
			403,
			'Compute Engine API has not been used in project lab-123 before or it is disabled.',
			'accessNotConfigured'
		);
	}
	const body = init.body ? JSON.parse(String(init.body)) : null;
	const failure = fail?.(`${method} ${path}`);
	if (failure) return failure;

	if (path === 'zones') return json({ items: [{ name: 'us-central1-a', status: 'UP' }] });
	if (path === 'regions') {
		return json({
			items: [
				{ name: 'us-central1', status: 'UP' },
				{ name: 'europe-west2', status: 'UP' },
				{ name: 'mars-north1', status: 'DOWN' },
				{ name: 'antarctica-south9', status: 'UP' }
			]
		});
	}
	let m = path.match(/^regions\/([^/]+)$/);
	if (m) {
		const zones = ZONES[m[1]!];
		if (!zones) return googleError(404, 'not found', 'notFound');
		return json({ name: m[1], zones: zones.map((z) => `${prefix}zones/${z}`) });
	}
	if (path === 'global/networks/default') return json({ name: 'default' });
	if (path.startsWith('global/networks/')) return googleError(404, 'not found', 'notFound');

	m = path.match(/^global\/firewalls(?:\/(.+))?$/);
	if (m) {
		if (forbidFirewalls) {
			return googleError(403, "Required 'compute.firewalls.get' permission", 'forbidden');
		}
		if (method === 'GET' && !m[1]) {
			// a rule a page, so paging is exercised
			const all = [...firewalls.values()];
			const page = Number(url.searchParams.get('pageToken') ?? 0);
			return json({
				...(all.length ? { items: all.slice(page, page + 1) } : {}),
				...(page + 1 < all.length ? { nextPageToken: String(page + 1) } : {})
			});
		}
		if (m[1] && !firewalls.has(m[1])) return googleError(404, 'not found', 'notFound');
		if (method === 'GET') return json(firewalls.get(m[1]!));
		if (method === 'POST' && firewalls.has(body.name)) {
			return googleError(409, `The resource '${body.name}' already exists`, 'alreadyExists');
		}
		if (method === 'DELETE') firewalls.delete(m[1]!);
		else {
			expect(body.name).toMatch(/^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/);
			for (const tag of body.targetTags) expect(tag).toMatch(/^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/);
			firewalls.set(body.name, {
				...body,
				network: `${prefix}${body.network}`,
				disabled: false
			});
		}
		onChange?.();
		return operation(null);
	}
	m = path.match(/^(?:zones\/([^/]+)|global)\/operations\/(.+)$/);
	if (m) {
		const op = operations.get(m[2]!)!;
		op.polls++;
		return json({
			name: m[2],
			status: op.polls > 1 ? 'DONE' : 'RUNNING',
			...(m[1] ? { zone: `${prefix}zones/${m[1]}` } : {}),
			...(op.polls > 1 && op.error ? { error: { errors: [op.error] } } : {})
		});
	}
	m = path.match(/^zones\/([^/]+)\/machineTypes(?:\/(.+))?$/);
	if (m) {
		// europe-west2-a has no e2 machines in this fake
		const types = MACHINE_TYPES.filter(
			(t) => !(m![1] === 'us-central1-c' && t.name === 'e2-micro')
		);
		if (m[2]) {
			const found = types.find((t) => t.name === m![2]);
			return found ? json(found) : googleError(404, 'not found', 'notFound');
		}
		return json({ items: types });
	}
	if (path === 'aggregated/instances') {
		const items: Record<string, { instances: Vm[] }> = {};
		for (const vm of vms) {
			const zone = `zones/${vm.zone.split('/').pop()}`;
			(items[zone] ??= { instances: [] }).instances.push(vm);
		}
		return json({ items });
	}
	m = path.match(/^zones\/([^/]+)\/disks\/([^/]+)\/resize$/);
	if (m && method === 'POST') {
		const disk = vms
			.flatMap((v) => v.disks ?? [])
			.find((d) => d.source.endsWith(`/zones/${m![1]}/disks/${m![2]}`));
		if (!disk) return googleError(404, 'not found', 'notFound');
		if (Number(body.sizeGb) <= Number(disk.diskSizeGb)) {
			return googleError(
				400,
				'Requested disk size cannot be smaller than the current size',
				'invalid'
			);
		}
		disk.diskSizeGb = String(body.sizeGb);
		return operation(m[1]!);
	}
	m = path.match(/^zones\/([^/]+)\/instances\/([^/]+)\/reset$/);
	if (m && method === 'POST') {
		resets.push(m[2]!);
		return operation(m[1]!);
	}
	m = path.match(/^zones\/([^/]+)\/instances\/([^/]+)\/(start|stop)$/);
	if (m && method === 'POST') {
		const vm = vms.find((v) => v.name === m![2] && v.zone.endsWith(`/zones/${m![1]}`));
		if (!vm) return googleError(404, 'not found', 'notFound');
		vm.status = m[3] === 'start' ? 'RUNNING' : 'TERMINATED';
		return operation(m[1]!);
	}
	m = path.match(/^zones\/([^/]+)\/instances\/([^/]+)\/setMachineType$/);
	if (m && method === 'POST') {
		const vm = vms.find((v) => v.name === m![2] && v.zone.endsWith(`/zones/${m![1]}`));
		if (!vm) return googleError(404, 'not found', 'notFound');
		if (vm.status !== 'TERMINATED') {
			return googleError(400, 'The instance must be stopped to change its machine type', 'invalid');
		}
		vm.machineType = body.machineType;
		return operation(m[1]!);
	}
	m = path.match(/^zones\/([^/]+)\/instances\/([^/]+)\/setTags$/);
	if (m && method === 'POST') {
		const vm = vms.find((v) => v.name === m![2] && v.zone.endsWith(`/zones/${m![1]}`));
		if (!vm) return googleError(404, 'not found', 'notFound');
		if (staleTags || body.fingerprint !== vm.tags?.fingerprint) {
			return googleError(
				412,
				'Supplied fingerprint does not match current metadata fingerprint.',
				'conditionNotMet'
			);
		}
		vm.tags = { items: body.items, fingerprint: `fp-${++opSeq}` };
		return operation(m[1]!);
	}
	m = path.match(/^zones\/([^/]+)\/instances(?:\/(.+))?$/);
	if (m) {
		const [, zone, name] = m;
		if (method === 'POST') {
			if (vms.some((v) => v.name === body.name)) {
				return googleError(409, `The resource '${body.name}' already exists`, 'alreadyExists');
			}
			const vm: Vm = {
				name: body.name,
				zone: `${prefix}zones/${zone}`,
				status: 'PROVISIONING',
				labels: body.labels,
				tags: { items: body.tags.items, fingerprint: 'fp-1' },
				body,
				networkInterfaces: [
					{
						network: `${prefix}global/networks/${body.networkInterfaces[0].network.split('/').pop()}`,
						accessConfigs: [{ natIP: '203.0.113.20' }]
					}
				],
				// Google names the boot disk after the VM
				disks: [
					{
						boot: true,
						source: `${prefix}zones/${zone}/disks/${body.name}`,
						diskSizeGb: String(body.disks[0].initializeParams.diskSizeGb)
					}
				]
			};
			vms.push(vm);
			if (exhausted.has(zone!)) {
				vm.status = 'TERMINATED';
				return operation(zone!, {
					code: 'ZONE_RESOURCE_POOL_EXHAUSTED',
					message: `The zone '${zone}' does not have enough resources available`
				});
			}
			return operation(zone!);
		}
		const vm = vms.find((v) => v.name === name && v.zone.endsWith(`/zones/${zone}`));
		if (!vm) return googleError(404, 'not found', 'notFound');
		if (method === 'GET') return json(vm);
		if (method === 'DELETE') {
			vms = vms.filter((v) => v !== vm);
			return operation(zone!);
		}
	}
	return googleError(501, `unexpected ${method} ${path}`, 'unexpected');
}

const fetcher = (async (input: string | URL, init: RequestInit = {}) =>
	handle(new URL(String(input)), init)) as typeof fetch;

const adapter = gcpAdapter({ fetch: fetcher, pollMs: 1 });
/** An adapter with its own price cache. */
const fresh = (options: GcpOptions = {}) => gcpAdapter({ fetch: fetcher, pollMs: 1, ...options });

const spec = (overrides: Partial<NodeSpec> = {}): NodeSpec => ({
	name: 'gcp-node',
	region: 'us-central1',
	offer: 'e2-micro',
	install: {
		url: 'https://tramline.example.com',
		token: 'tljoin_abc',
		command: 'curl … | sudo sh'
	},
	userData: '#cloud-config',
	seedUrl: 'https://tramline.example.com/api/agent/v1/seed/x/',
	...overrides
});

beforeEach(reset);

describe('GCP adapter', () => {
	it('passes the conformance suite', async () => {
		const steps = await conformance(adapter, {
			credentials: creds(),
			invalidCredentials: creds({ serviceAccountKey: keyJson(pem(other)) }),
			region: 'us-central1',
			pollMs: 1
		});
		expect(steps).toContain('no orphans');
		expect(steps).toContain('setPorts');
		expect(vms.map((v) => v.name)).toEqual(['someone-elses-vm']);
		// the shared rules stay for the next node; the VM's own are gone
		expect([...firewalls.keys()]).toEqual(['tramline-mesh-default', 'tramline-edge-default']);
	});

	it('rejects a key that isn’t a service account key, before calling Google', () => {
		const schema = adapter.credentials;
		expect(
			schema.safeParse(creds({ serviceAccountKey: '{"type":"authorized_user"}' })).success
		).toBe(false);
		expect(schema.safeParse(creds({ serviceAccountKey: 'not json' })).success).toBe(false);
		expect(schema.safeParse({ serviceAccountKey: keyJson() }).data).toMatchObject({
			network: 'default',
			diskGb: 40,
			openMeshPort: true
		});
	});

	it('explains a refused key, a missing network and a disabled API', async () => {
		await expect(
			adapter.validate(creds({ serviceAccountKey: keyJson(pem(other)) }))
		).rejects.toThrow(/Google refused the service account key: Invalid JWT Signature/);
		await expect(adapter.validate(creds({ network: 'prod-vpc' }))).rejects.toThrow(
			/no network called prod-vpc/
		);
		apiDisabled = true;
		await expect(adapter.validate(creds())).rejects.toThrow(
			/Compute Engine API is off in project lab-123/
		);
	});

	it('says which role is missing when it can’t manage firewall rules', async () => {
		forbidFirewalls = true;
		await expect(adapter.validate(creds())).rejects.toThrow(/Compute Security Admin/);
		await expect(adapter.validate(creds({ openMeshPort: false }))).resolves.toBeUndefined();
	});

	it('signs in once and reuses the access token', async () => {
		const once = gcpAdapter({ fetch: fetcher, pollMs: 1 });
		const key = keyJson(pem(keys), 'tramline@lab-123.iam.gserviceaccount.com');
		await once.listRegions(creds({ serviceAccountKey: key }));
		await once.listRegions(creds({ serviceAccountKey: key }));
		expect(tokenRequests).toBeLessThanOrEqual(1);
	});

	it('lists the regions that are up, with where they are', async () => {
		expect(await adapter.listRegions(creds())).toEqual([
			{ id: 'antarctica-south9', name: 'antarctica-south9' },
			{ id: 'europe-west2', name: 'europe-west2 (London)' },
			{ id: 'us-central1', name: 'us-central1 (Iowa)' }
		]);
	});

	it('offers general-purpose sizes up to 16 vCPUs, smallest first', async () => {
		const offers = await adapter.listOffers(creds(), 'us-central1');
		expect(offers.map((o) => o.id)).toEqual([
			'e2-micro',
			'e2-medium',
			'c4-standard-2',
			'e2-standard-2',
			'n2d-standard-2',
			'n2-standard-4'
		]);
		expect(offers[0]).toEqual({
			id: 'e2-micro',
			region: 'us-central1',
			name: 'e2-micro',
			vcpus: 2,
			memoryMb: 1024,
			diskGb: 20,
			arch: 'amd64',
			gpu: null,
			hourly: expect.any(Number),
			spotHourly: expect.any(Number),
			egressPerGb: 0.12
		});
		await expect(adapter.listOffers(creds(), 'nowhere1')).rejects.toThrow(
			/no region called nowhere1/
		);
	});

	it('creates a labelled VM with cloud-init, no service account and a public address', async () => {
		const node = await adapter.createNode(creds(), spec());
		// us-central1-a is the first zone with an e2-micro (the fake's -c has none)
		expect(node).toEqual({
			id: 'us-central1-a/gcp-node',
			name: 'gcp-node',
			region: 'us-central1',
			status: 'provisioning',
			address: null,
			instructions: null
		});
		const vm = vms.find((v) => v.name === 'gcp-node')!;
		expect(vm.body).toMatchObject({
			machineType: 'zones/us-central1-a/machineTypes/e2-micro',
			labels: { tramline: 'node' },
			tags: { items: ['tramline'] },
			serviceAccounts: [],
			disks: [
				{
					boot: true,
					autoDelete: true,
					initializeParams: {
						sourceImage: 'projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64',
						diskSizeGb: '20'
					}
				}
			],
			networkInterfaces: [
				{ network: 'global/networks/default', accessConfigs: [{ type: 'ONE_TO_ONE_NAT' }] }
			]
		});
		const userData = (vm.body!.metadata as { items: { key: string; value: string }[] }).items[0]!;
		expect(userData.key).toBe('user-data');
		expect(userData.value).toMatch(/^#cloud-config/);
		expect(userData.value).toContain(METADATA_ADDRESS);
		expect(userData.value).toContain("--token 'tljoin_abc'");
		expect(userData.value).toContain('--endpoint "${ADDRESS}:51820"');

		// the mesh port is opened once, for VMs with the tag
		expect(firewalls.get('tramline-mesh-default')).toMatchObject({
			network: `${COMPUTE}projects/lab-123/global/networks/default`,
			allowed: [{ IPProtocol: 'udp', ports: ['51820'] }],
			targetTags: ['tramline']
		});
		await adapter.createNode(creds(), spec({ name: 'second' }));
		expect(requests.filter((r) => r === 'POST global/firewalls')).toHaveLength(1);

		expect(await adapter.getNode(creds(), node.id)).toMatchObject({
			status: 'provisioning',
			address: '203.0.113.20'
		});
	});

	it('makes a Spot VM that’s deleted when reclaimed, only when asked to', async () => {
		expect(adapter.capabilities.spot).toBe(true);
		await adapter.createNode(creds(), spec({ name: 'on-demand' }));
		const onDemand = vms.find((v) => v.name === 'on-demand')!;
		expect(onDemand.body).not.toHaveProperty('scheduling');
		expect(onDemand.labels).toEqual({ tramline: 'node' });

		const node = await adapter.createNode(creds(), spec({ name: 'cheap', spot: true }));
		const spot = vms.find((v) => v.name === 'cheap')!;
		expect(spot.body!.scheduling).toEqual({
			provisioningModel: 'SPOT',
			instanceTerminationAction: 'DELETE',
			automaticRestart: false,
			onHostMaintenance: 'TERMINATE'
		});
		expect(spot.labels).toEqual({ tramline: 'node', 'tramline-spot': 'true' });
		// otherwise it's made like any other node
		for (const field of ['machineType', 'tags', 'disks', 'networkInterfaces', 'serviceAccounts']) {
			expect(spot.body![field]).toEqual(onDemand.body![field]);
		}
		expect((await adapter.listNodes(creds())).map((n) => n.id)).toContain(node.id);

		// Google takes it back: the VM is deleted, so the node is gone
		vms = vms.filter((v) => v !== spot);
		expect(await adapter.getNode(creds(), node.id)).toBeNull();
	});

	it('tries the next zone when one has no room', async () => {
		exhausted.add('us-central1-a');
		const node = await adapter.createNode(creds(), spec());
		expect(node.id).toBe('us-central1-b/gcp-node');
		expect(vms.filter((v) => v.name === 'gcp-node')).toHaveLength(1);

		exhausted.add('us-central1-b');
		await expect(adapter.createNode(creds(), spec({ name: 'full' }))).rejects.toThrow(
			/No zone in us-central1 has room for a e2-micro right now/
		);
		expect(vms.some((v) => v.name === 'full')).toBe(false);
		await expect(
			adapter.createNode(
				creds(),
				spec({ name: 'x', region: 'europe-west2', offer: 'c4-standard-8' })
			)
		).rejects.toThrow(/No zone in europe-west2 offers c4-standard-8/);
	});

	it('won’t reuse a name, and leaves the firewall alone when asked to', async () => {
		await adapter.createNode(creds({ openMeshPort: false }), spec());
		expect(firewalls.size).toBe(0);
		await expect(adapter.createNode(creds({ openMeshPort: false }), spec())).rejects.toThrow(
			/already has a VM called gcp-node/
		);
	});

	it('only lists and destroys VMs it created', async () => {
		await adapter.createNode(creds(), spec());
		expect((await adapter.listNodes(creds())).map((n) => n.id)).toEqual(['us-central1-a/gcp-node']);
		expect(await adapter.getNode(creds(), 'us-central1-a/someone-elses-vm')).toBeNull();
		await expect(adapter.destroyNode(creds(), 'us-central1-a/someone-elses-vm')).rejects.toThrow(
			/wasn't created by Tramline/
		);
		await adapter.destroyNode(creds(), 'us-central1-a/gcp-node');
		await adapter.destroyNode(creds(), 'us-central1-a/gcp-node');
		expect(vms.map((v) => v.name)).toEqual(['someone-elses-vm']);
		await expect(adapter.destroyNode(creds(), '../etc')).rejects.toThrow(/isn't a GCP machine ID/);
	});

	it('explains failures it can’t recover from', async () => {
		const failing = (response: () => Promise<Response>) =>
			gcpAdapter({
				pollMs: 1,
				fetch: (async (input: string | URL, init: RequestInit = {}) =>
					String(input).includes('oauth2')
						? handle(new URL(String(input)), init)
						: response()) as typeof fetch
			});
		await expect(
			failing(() => Promise.reject(new Error('ECONNRESET'))).listRegions(creds())
		).rejects.toThrow(/Couldn’t reach Google Cloud: ECONNRESET/);
		await expect(
			failing(async () =>
				googleError(403, 'Billing account for project is not found', 'billing')
			).listRegions(creds())
		).rejects.toThrow(/needs a billing account/);
		await expect(
			failing(async () =>
				googleError(403, "Required 'compute.regions.list'", 'forbidden')
			).listRegions(creds())
		).rejects.toThrow(/Compute Instance Admin \(v1\)/);
		await expect(
			failing(async () => new Response('oops', { status: 502 })).listRegions(creds())
		).rejects.toThrow(/Google Cloud: HTTP 502/);

		const broken = keyJson('-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----');
		await expect(adapter.listRegions(creds({ serviceAccountKey: broken }))).rejects.toThrow(
			/private key couldn’t be read/
		);
		await expect(adapter.listRegions(creds({ serviceAccountKey: 'garbage' }))).rejects.toThrow(
			/isn’t a valid JSON key/
		);
	});

	it('can’t open the mesh port without the role, and reports the VM’s state', async () => {
		forbidFirewalls = true;
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/Compute Security Admin/);
		forbidFirewalls = false;
		const node = await adapter.createNode(creds(), spec());
		const vm = vms.find((v) => v.name === 'gcp-node')!;
		for (const [status, expected] of [
			['RUNNING', 'running'],
			['STAGING', 'provisioning'],
			['TERMINATED', 'stopped'],
			['SOMETHING_NEW', 'unknown']
		] as const) {
			vm.status = status;
			expect((await adapter.getNode(creds(), node.id))!.status).toBe(expected);
		}
	});

	it('opens TCP 80 and 443 to an edge VM only, through its tag, and closes them again', async () => {
		const node = await adapter.createNode(creds(), spec());
		const vm = vms.find((v) => v.name === 'gcp-node')!;
		await adapter.setEdge!(creds(), node.id, true);
		expect(vm.tags!.items).toEqual(['tramline', 'tramline-edge']);
		expect(firewalls.get('tramline-edge-default')).toMatchObject({
			network: `${COMPUTE}projects/lab-123/global/networks/default`,
			direction: 'INGRESS',
			allowed: [{ IPProtocol: 'tcp', ports: ['80', '443'] }],
			sourceRanges: ['0.0.0.0/0'],
			targetTags: ['tramline-edge']
		});
		// the mesh rule is untouched, and opening again changes nothing
		expect(firewalls.get('tramline-mesh-default')!.targetTags).toEqual(['tramline']);
		const before = requests.length;
		await adapter.setEdge!(creds(), node.id, true);
		expect(requests.slice(before).filter((r) => r.startsWith('POST'))).toEqual([]);

		await adapter.setEdge!(creds(), node.id, false);
		expect(vm.tags!.items).toEqual(['tramline']);
		// the rule stays, matching nothing
		expect(firewalls.has('tramline-edge-default')).toBe(true);
		await adapter.setEdge!(creds(), node.id, false);
		expect(requests.filter((r) => r.endsWith('/setTags'))).toHaveLength(2);

		// a VM that's gone has nothing to close, and can't be opened
		await adapter.setEdge!(creds(), 'us-central1-a/gone', false);
		await expect(adapter.setEdge!(creds(), 'us-central1-a/gone', true)).rejects.toThrow(
			/There is no VM/
		);
	});

	it('only tags VMs it created, and says which role opening the ports needs', async () => {
		await expect(adapter.setEdge!(creds(), 'us-central1-a/someone-elses-vm', true)).rejects.toThrow(
			/wasn't created by Tramline/
		);
		expect(vms[0]!.tags!.items).toEqual(['web']);

		const node = await adapter.createNode(creds({ openMeshPort: false }), spec());
		forbidFirewalls = true;
		await expect(adapter.setEdge!(creds(), node.id, true)).rejects.toThrow(
			/Compute Security Admin, or allow TCP 80 and 443 to VMs tagged “tramline-edge”/
		);
		forbidFirewalls = false;
		// tags changed by someone else since they were read: Google refuses, and nothing changes
		staleTags = true;
		await expect(adapter.setEdge!(creds(), node.id, true)).rejects.toThrow(/fingerprint/);
		expect(vms.find((v) => v.name === 'gcp-node')!.tags!.items).toEqual(['tramline']);
	});

	it('grows a VM’s disk, then restarts it so Ubuntu grows its filesystem', async () => {
		const node = await adapter.createNode(creds(), spec());
		const vm = vms.find((v) => v.name === 'gcp-node')!;
		expect(vm.disks![0]!.diskSizeGb).toBe('20');
		await adapter.resizeDisk!(creds(), node.id, 50);
		expect(vm.disks![0]!.diskSizeGb).toBe('50');
		expect(resets).toEqual(['gcp-node']);
		// resized first, restarted after
		const posts = requests.filter((r) => r.startsWith('POST') && /resize|reset/.test(r));
		expect(posts.map((r) => r.split('/').pop())).toEqual(['resize', 'reset']);

		// disks only grow, and nothing restarts when it can't
		await expect(adapter.resizeDisk!(creds(), node.id, 50)).rejects.toThrow(
			"gcp-node's disk is already 50 GB, and a disk can only grow"
		);
		expect(resets).toHaveLength(1);
	});

	it('only resizes VMs it created, and ones that are there', async () => {
		vms[0]!.disks = [
			{
				boot: true,
				source: `${COMPUTE}projects/lab-123/zones/us-central1-a/disks/someone-elses-vm`,
				diskSizeGb: '10'
			}
		];
		await expect(
			adapter.resizeDisk!(creds(), 'us-central1-a/someone-elses-vm', 50)
		).rejects.toThrow(/wasn't created by Tramline/);
		expect(vms[0]!.disks![0]!.diskSizeGb).toBe('10');
		await expect(adapter.resizeDisk!(creds(), 'us-central1-a/gone', 50)).rejects.toThrow(
			/There is no VM/
		);
		const node = await adapter.createNode(creds(), spec());
		vms.find((v) => v.name === 'gcp-node')!.disks = [];
		await expect(adapter.resizeDisk!(creds(), node.id, 50)).rejects.toThrow(/no boot disk/);
		expect(resets).toEqual([]);
	});

	it('restarts a VM with a reset, or starts it when it has stopped', async () => {
		const node = await adapter.createNode(creds(), spec());
		const vm = vms.find((v) => v.name === 'gcp-node')!;
		vm.status = 'RUNNING';
		await adapter.restart!(creds(), node.id);
		expect(resets).toEqual(['gcp-node']);

		vm.status = 'TERMINATED';
		await adapter.restart!(creds(), node.id);
		expect(resets).toEqual(['gcp-node']);
		expect(vm.status).toBe('RUNNING');

		await expect(adapter.restart!(creds(), 'us-central1-a/someone-elses-vm')).rejects.toThrow(
			/wasn't created by Tramline/
		);
		await expect(adapter.restart!(creds(), 'us-central1-a/gone')).rejects.toThrow(/There is no VM/);
		expect(resets).toEqual(['gcp-node']);
	});

	/** An adapter whose requests `fail` can drop, before or after Google does them. */
	const flaky = (fail: (method: string, path: string) => 'before' | 'after' | null) =>
		fresh({
			fetch: (async (input: string | URL, init: RequestInit = {}) => {
				const url = new URL(String(input));
				const when = fail(init.method ?? 'GET', url.pathname);
				if (when === 'before') throw new TypeError('socket hang up');
				const response = await handle(url, init);
				if (when === 'after') throw new TypeError('socket hang up');
				return response;
			}) as typeof fetch
		});

	it('asks for the same VM again when the answer is lost', async () => {
		const ids: (string | null)[] = [];
		const a = fresh({
			fetch: (async (input: string | URL, init: RequestInit = {}) => {
				const url = new URL(String(input));
				if (init.method === 'POST' && url.pathname.endsWith('/instances')) {
					ids.push(url.searchParams.get('requestId'));
					if (ids.length === 1) throw new TypeError('socket hang up');
				}
				return handle(url, init);
			}) as typeof fetch
		});
		await a.createNode(creds(), spec());
		expect(ids).toHaveLength(2);
		expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
		expect(ids[1]).toBe(ids[0]);
	});

	it('deletes a VM whose creation it can no longer follow', async () => {
		const polling = (path: string) => path.includes('/operations/');
		const a = flaky((_method, path) => (polling(path) ? 'before' : null));
		await expect(a.createNode(creds(), spec())).rejects.toThrow(/Google/);
		expect(vms.some((v) => v.name === 'gcp-node')).toBe(false);

		// one it can't delete either is said to be there
		const b = flaky((method, path) => (polling(path) || method === 'DELETE' ? 'before' : null));
		await expect(b.createNode(creds(), spec())).rejects.toThrow(
			/gcp-node may have been created all the same/
		);
		expect(vms.some((v) => v.name === 'gcp-node')).toBe(true);
	});

	it('follows an operation through a dropped request or two', async () => {
		let drops = 2;
		const a = flaky((_method, path) =>
			path.includes('/operations/') && drops-- > 0 ? 'before' : null
		);
		await a.createNode(creds(), spec());
		expect(vms.some((v) => v.name === 'gcp-node')).toBe(true);
	});

	it('starts a VM again when its machine type cannot change', async () => {
		const node = await adapter.createNode(creds(), spec());
		const vm = vms.find((v) => v.name === 'gcp-node')!;
		vm.status = 'RUNNING';
		const a = flaky((_method, path) => (path.endsWith('/setMachineType') ? 'before' : null));
		await expect(a.resize!(creds(), node.id, 'e2-standard-2')).rejects.toThrow(
			/gcp-node is running at its old size/
		);
		expect(vm.status).toBe('RUNNING');
	});

	it('changes the machine type of a VM it created: stopped, set, started', async () => {
		const node = await adapter.createNode(creds(), spec());
		const vm = vms.find((v) => v.name === 'gcp-node')!;
		vm.status = 'RUNNING';
		requests.length = 0;
		await adapter.resize!(creds(), node.id, 'e2-standard-2');
		expect(vm.machineType).toBe('zones/us-central1-a/machineTypes/e2-standard-2');
		expect(vm.status).toBe('RUNNING');
		const posts = requests.filter((r) => r.startsWith('POST') && /instances\//.test(r));
		expect(posts.map((r) => r.split('/').pop())).toEqual(['stop', 'setMachineType', 'start']);

		// nothing is stopped for a size that isn't there, or someone else's VM
		requests.length = 0;
		await expect(adapter.resize!(creds(), node.id, 'e2-huge-999')).rejects.toThrow(
			/no size e2-huge-999/
		);
		await expect(
			adapter.resize!(creds(), 'us-central1-a/someone-elses-vm', 'e2-standard-2')
		).rejects.toThrow(/wasn't created by Tramline/);
		expect(requests.some((r) => r.endsWith('/stop'))).toBe(false);
	});

	it('names VMs the way GCE allows', () => {
		expect(instanceName('gcp-node')).toBe('gcp-node');
		expect(instanceName('GPU_Box.1')).toBe('gpu-box-1');
		expect(instanceName('1st')).toBe('tl-1st');
		expect(instanceName('a'.repeat(70) + '-b')).toHaveLength(63);
		expect(instanceName('--a--b--')).toBe('a-b');
		expect(instanceName('a'.repeat(62) + '-b')).toBe('a'.repeat(62));
		// hyphen runs that once made trimming quadratic
		const started = performance.now();
		expect(instanceName(`a${'-'.repeat(100_000)}b`)).toBe('a-b');
		expect(performance.now() - started).toBeLessThan(100);
	});
});

describe('public ports on Google Cloud', () => {
	const ANYONE = ['0.0.0.0/0'];
	const mail = { port: 25, allow: ANYONE };
	const imaps = { port: 993, allow: ANYONE };
	const admin = { port: 9443, allow: ['203.0.113.7', '198.51.100.0/24'] };

	async function machine(name = 'gcp-node') {
		const { id } = await adapter.createNode(creds(), spec({ name }));
		return { id, vm: vms.find((v) => v.name === name)!, tag: portsTag(id) };
	}
	/** What a tag's rules let in, as `25 0.0.0.0/0`. */
	const allowed = (tag: string) =>
		[...firewalls.values()]
			.filter((r) => (r.targetTags as string[]).includes(tag) && !r.disabled)
			.flatMap((r) =>
				(r.allowed as { ports: string[] }[])[0]!.ports.flatMap((port) =>
					(r.sourceRanges as string[]).map((source) => `${port} ${source}`)
				)
			)
			.sort();
	/** What the internet can connect to on a VM. */
	const open = (vm: Vm) => vm.tags!.items.flatMap(allowed).sort();
	const own = (tag: string) => [...firewalls.keys()].filter((name) => name.startsWith(tag));

	it('opens ports to one VM through a tag and rules of its own', async () => {
		const { id, vm, tag } = await machine();
		const other = await machine('other');
		await adapter.setPorts!(creds(), id, [mail, admin, imaps]);
		expect(tag).toMatch(/^tramline-ports-[0-9a-f]{16}$/);
		expect(vm.tags!.items).toEqual(['tramline', tag]);
		expect(other.vm.tags!.items).toEqual(['tramline']);
		// a rule for each list of who may connect
		expect(own(tag).map((name) => firewalls.get(name))).toEqual([
			expect.objectContaining({
				direction: 'INGRESS',
				allowed: [{ IPProtocol: 'tcp', ports: ['25', '993'] }],
				sourceRanges: ['0.0.0.0/0'],
				targetTags: [tag]
			}),
			expect.objectContaining({
				allowed: [{ IPProtocol: 'tcp', ports: ['9443'] }],
				sourceRanges: ['198.51.100.0/24', '203.0.113.7/32'],
				targetTags: [tag]
			})
		]);

		// asked again, nothing changes
		const before = requests.length;
		await adapter.setPorts!(creds(), id, [admin, imaps, mail]);
		expect(requests.slice(before).filter((r) => !r.startsWith('GET'))).toEqual([]);
	});

	it('changes addresses and drops a port without closing the ones that stay', async () => {
		const { id, vm, tag } = await machine();
		await adapter.setPorts!(creds(), id, [mail, imaps, admin]);
		const seen: string[][] = [];
		onChange = () => seen.push(open(vm));
		await adapter.setPorts!(creds(), id, [mail, { ...admin, allow: ['203.0.113.8'] }]);
		expect(allowed(tag)).toEqual(['25 0.0.0.0/0', '9443 203.0.113.8/32']);
		expect(seen).toHaveLength(4);
		for (const rules of seen) {
			expect(rules).toContain('25 0.0.0.0/0');
			expect(rules.some((r) => r.startsWith('9443'))).toBe(true);
		}
	});

	it('closes them all by removing the tag and the rules', async () => {
		const { id, vm, tag } = await machine();
		await adapter.setPorts!(creds(), id, [mail, admin]);
		await adapter.setPorts!(creds(), id, []);
		expect(vm.tags!.items).toEqual(['tramline']);
		expect(own(tag)).toEqual([]);
		const before = requests.length;
		await adapter.setPorts!(creds(), id, []);
		expect(requests.slice(before).filter((r) => !r.startsWith('GET'))).toEqual([]);
	});

	it('leaves the edge ports alone, whichever comes first', async () => {
		const { id, vm } = await machine();
		const base = ['443 0.0.0.0/0', '51820 0.0.0.0/0', '80 0.0.0.0/0'];
		await adapter.setPorts!(creds(), id, [mail]);
		await adapter.setEdge!(creds(), id, true);
		expect(open(vm)).toEqual(['25 0.0.0.0/0', ...base]);
		await adapter.setPorts!(creds(), id, []);
		expect(open(vm)).toEqual(base);
		await adapter.setPorts!(creds(), id, [imaps]);
		await adapter.setEdge!(creds(), id, false);
		expect(open(vm)).toEqual(['51820 0.0.0.0/0', '993 0.0.0.0/0']);
	});

	it('puts a rule someone changed right again', async () => {
		const { id, tag } = await machine();
		await adapter.setPorts!(creds(), id, [mail]);
		const [name] = own(tag);
		const made = firewalls.get(name!)!;
		for (const change of [
			{ disabled: true },
			{ sourceTags: ['web'] },
			{ allowed: [{ IPProtocol: 'tcp', ports: ['22', '25'] }] }
		]) {
			firewalls.set(name!, { ...made, ...change });
			await adapter.setPorts!(creds(), id, [mail]);
			expect(firewalls.get(name!)).toEqual(made);
		}
	});

	it.each(['POST global/firewalls', 'DELETE global/firewalls', 'POST zones'])(
		'finishes on a retry when a %s request fails part-way',
		async (request) => {
			const { id, vm, tag } = await machine();
			const attempt = async (ports: Parameters<typeof portSources>[0]) => {
				let failed = false;
				fail = (r) => {
					if (failed || !r.startsWith(request)) return null;
					failed = true;
					return googleError(500, 'Internal error', 'backendError');
				};
				const result = await adapter.setPorts!(creds(), id, ports).then(
					() => 'done',
					(error: Error) => error.message
				);
				expect(result).toBe(failed ? 'Google Cloud: Internal error' : 'done');
				await adapter.setPorts!(creds(), id, ports);
			};
			await attempt([mail, admin]);
			expect(open(vm)).toHaveLength(4);
			await attempt([mail]);
			expect(open(vm)).toEqual(['25 0.0.0.0/0', '51820 0.0.0.0/0']);
			await attempt([]);
			expect(open(vm)).toEqual(['51820 0.0.0.0/0']);
			expect(own(tag)).toEqual([]);
		}
	);

	it('reads the tags again when they changed meanwhile, and gives up when they keep changing', async () => {
		const { id, vm, tag } = await machine();
		let changes = 1;
		fail = (r) => {
			if (r.endsWith('/setTags') && changes-- > 0) {
				vm.tags = { items: [...vm.tags!.items, 'web'], fingerprint: 'fp-new' };
			}
			return null;
		};
		await adapter.setPorts!(creds(), id, [mail]);
		expect(vm.tags!.items).toEqual(['tramline', 'web', tag]);
		staleTags = true;
		await expect(adapter.setPorts!(creds(), id, [])).rejects.toThrow(/fingerprint/);
	});

	it('changes two VMs at once without mixing them up', async () => {
		const [a, b] = [await machine('a'), await machine('b')];
		await Promise.all([
			adapter.setPorts!(creds(), a.id, [mail]),
			adapter.setPorts!(creds(), b.id, [mail])
		]);
		await Promise.all([
			adapter.setPorts!(creds(), a.id, []),
			adapter.setPorts!(creds(), b.id, [mail, admin])
		]);
		expect(open(a.vm)).toEqual(['51820 0.0.0.0/0']);
		expect(allowed(b.tag)).toHaveLength(3);
		expect(b.vm.tags!.items).toContain(b.tag);
	});

	it('leaves VMs and rules it didn’t create alone', async () => {
		const theirs = 'us-central1-a/someone-elses-vm';
		await expect(adapter.setPorts!(creds(), theirs, [mail])).rejects.toThrow(/left alone/);
		await expect(adapter.setPorts!(creds(), theirs, [])).rejects.toThrow(/left alone/);
		expect(vms[0]!.tags!.items).toEqual(['web']);

		const { id, vm, tag } = await machine();
		const rule = { name: `${tag}-web`, targetTags: ['web'], allowed: [] };
		firewalls.set(rule.name, rule);
		await expect(adapter.setPorts!(creds(), id, [mail])).rejects.toThrow(
			`The firewall rule ${tag}-web wasn't created by Tramline, so it was left alone`
		);
		expect(vm.tags!.items).toEqual(['tramline']);
		await adapter.destroyNode(creds(), id);
		expect(firewalls.get(rule.name)).toBe(rule);
	});

	it('closes a machine that is gone, but can’t open it', async () => {
		await adapter.setPorts!(creds(), 'us-central1-a/gone', []);
		await expect(adapter.setPorts!(creds(), 'us-central1-a/gone', [mail])).rejects.toThrow(
			/There is no VM/
		);
	});

	it('says which role is missing, or that the quota is used up', async () => {
		const { id, vm } = await machine();
		forbidFirewalls = true;
		await expect(adapter.setPorts!(creds(), id, [mail])).rejects.toThrow(
			/public ports can’t be opened or closed. Give it Compute Security Admin/
		);
		expect(vm.tags!.items).toEqual(['tramline']);
		forbidFirewalls = false;
		fail = (r) =>
			r === 'POST global/firewalls'
				? googleError(403, "Quota 'FIREWALLS' exceeded. Limit: 100.0", 'quotaExceeded')
				: null;
		await expect(adapter.setPorts!(creds(), id, [mail])).rejects.toThrow(
			/quota of VPC firewall rules is used up/
		);
		apiDisabled = true;
		await expect(adapter.setPorts!(creds(), id, [mail])).rejects.toThrow(/Engine API is off/);
	});

	it('deletes the rules with the VM, also when Google already took it back', async () => {
		const [a, b] = [await machine('a'), await machine('b')];
		for (const { id } of [a, b]) await adapter.setPorts!(creds(), id, [mail]);
		await adapter.destroyNode(creds(), a.id);
		expect(own(a.tag)).toEqual([]);
		expect(own(b.tag)).toHaveLength(1);

		vms = vms.filter((v) => v !== b.vm);
		// a new VM of the same name doesn't get what the old one had open
		const again = await machine('b');
		expect(open(again.vm)).toEqual(['51820 0.0.0.0/0']);
		await adapter.setPorts!(creds(), again.id, [imaps]);
		expect(open(again.vm)).toEqual(['51820 0.0.0.0/0', '993 0.0.0.0/0']);

		vms = vms.filter((v) => v !== again.vm);
		await adapter.destroyNode(creds(), again.id);
		expect(own(again.tag)).toEqual([]);
	});

	it('deletes a VM without the firewall role, and fails only if it had ports open', async () => {
		const [a, b] = [await machine('a'), await machine('b')];
		await adapter.setPorts!(creds(), b.id, [mail]);
		forbidFirewalls = true;
		await adapter.destroyNode(creds(), a.id);
		await expect(adapter.destroyNode(creds(), b.id)).rejects.toThrow(/Compute Security Admin/);
		expect(vms.map((v) => v.name)).toEqual(['someone-elses-vm']);
		forbidFirewalls = false;
		await adapter.destroyNode(creds(), b.id);
		expect(own(b.tag)).toEqual([]);
	});

	it('refuses a port nobody may connect to, and an address that isn’t one', () => {
		expect(() => portSources([{ port: 25, allow: [] }])).toThrow(/nobody allowed/);
		expect(() => portSources([{ port: 25, allow: ['203.0.113.0/33'] }])).toThrow(/isn't an IPv4/);
	});
});

describe('GCP prices', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const hourly = async (region = 'us-central1', a = fresh()) =>
		Object.fromEntries(
			(await a.listOffers(creds(), region)).map((o) => [o.id, o.hourly] as const)
		) as Record<string, number | null>;

	it('prices each size from its family’s core and RAM rates, read across every page', async () => {
		const prices = await hourly();
		expect(catalogRequests.map((u) => u.searchParams.get('pageToken'))).toEqual([null, 'page-1']);
		expect(prices['e2-standard-2']).toBeCloseTo(2 * E2_CORE + 8 * E2_RAM, 9);
		// the commitment, custom, extended and sole-tenancy N2 SKUs are ignored
		expect(prices['n2-standard-4']).toBeCloseTo(4 * N2_CORE + 16 * N2_RAM, 9);
		// shared-core E2 types bill a fraction of a vCPU
		expect(prices['e2-micro']).toBeCloseTo(0.25 * E2_CORE + 1 * E2_RAM, 9);
		expect(prices['e2-medium']).toBeCloseTo(1 * E2_CORE + 4 * E2_RAM, 9);
		// n2d has no RAM rate in the catalog, and c4 none at all: unknown, not guessed
		expect(prices['n2d-standard-2']).toBeNull();
		expect(prices['c4-standard-2']).toBeNull();
	});

	it('uses the rates for the offer’s own region', async () => {
		const a = fresh();
		const london = await hourly('europe-west2', a);
		expect(london['e2-standard-2']).toBeCloseTo(2 * 0.028103 + 8 * 0.003766, 9);
		expect(london['n2-standard-4']).toBeNull();
		// one read of the catalog serves every region
		expect((await hourly('us-central1', a))['e2-standard-2']).toBeCloseTo(
			2 * E2_CORE + 8 * E2_RAM,
			9
		);
		expect(catalogRequests).toHaveLength(2);
	});

	it('prices spot VMs from the Spot Preemptible SKUs, where the catalog has them', async () => {
		const a = fresh();
		const offers = await a.listOffers(creds(), 'us-central1');
		const spot = Object.fromEntries(offers.map((o) => [o.id, o.spotHourly] as const));
		expect(spot['e2-standard-2']).toBeCloseTo(2 * 0.006543 + 8 * 0.000877, 9);
		expect(spot['e2-micro']).toBeCloseTo(0.25 * 0.006543 + 1 * 0.000877, 9);
		// the catalog has on-demand N2 rates but no spot ones, and nothing for n2d's RAM or c4
		expect(spot['n2-standard-4']).toBeNull();
		expect(spot['n2d-standard-2']).toBeNull();
		expect(spot['c4-standard-2']).toBeNull();
		// London has on-demand E2 rates only
		const london = await a.listOffers(creds(), 'europe-west2');
		expect(london.find((o) => o.id === 'e2-standard-2')!.hourly).not.toBeNull();
		expect(london.every((o) => o.spotHourly === null)).toBe(true);
		expect(offers.every((o) => o.egressPerGb === PREMIUM_EGRESS_PER_GB)).toBe(true);
		// spot rates are read from Preemptible SKUs, and never taken for on-demand ones
		const table: RateTable = new Map();
		for (const page of CATALOG) for (const s of page) addSku(table, s);
		const e2 = { name: 'e2-standard-2', guestCpus: 2, memoryMb: 8192 };
		expect(priceOf(table, e2, 'us-central1', 'Preemptible')).toBeCloseTo(
			2 * 0.006543 + 8 * 0.000877,
			9
		);
		expect(priceOf(table, e2, 'us-central1', 'OnDemand')).toBeCloseTo(2 * E2_CORE + 8 * E2_RAM, 9);
		expect(priceOf(table, e2, 'asia-south9', 'OnDemand')).toBeNull();
		expect(priceOf(table, { ...e2, name: 'f1-micro' }, 'us-central1', 'OnDemand')).toBeNull();
	});

	it('reads Google’s money as units plus nanos', () => {
		expect(money({ currencyCode: 'USD', units: '1', nanos: 500_000_000 })).toBe(1.5);
		expect(money({ units: 2 })).toBe(2);
		expect(money({ nanos: 21_811_000 })).toBeCloseTo(0.021811, 12);
		expect(money({ currencyCode: 'EUR', units: '1' })).toBeNull();
		expect(money({ units: '-1' })).toBeNull();
		expect(money({ units: 'lots' })).toBeNull();
		expect(money(undefined)).toBeNull();
	});

	it('takes the last tier, and skips SKUs with the wrong shape', () => {
		const table: RateTable = new Map();
		const tiered = sku('E2 Instance Core running in Americas', ['us-central1'], { nanos: 0 });
		tiered.pricingInfo![0]!.pricingExpression!.tieredRates!.push({
			unitPrice: { currencyCode: 'USD', units: '0', nanos: 21_811_000 }
		});
		addSku(table, tiered);
		addSku(
			table,
			sku(
				'E2 Instance Ram running in Americas',
				['us-central1'],
				{ nanos: 1 },
				{
					usageUnit: 'h'
				}
			)
		);
		addSku(
			table,
			sku(
				'E2 Instance Ram running in Americas',
				['us-east1'],
				{ nanos: 1 },
				{
					usageType: 'Preemptible'
				}
			)
		);
		addSku(table, { description: 'E2 Instance Ram running in Americas' });
		addSku(table, {
			...sku('C3 Instance Core running in Americas', ['us-central1'], { nanos: 1 }),
			category: { resourceFamily: 'License', usageType: 'OnDemand' }
		});
		addSku(table, {});
		expect([...table]).toEqual([['us-central1|E2|OnDemand|core', 0.021811]]);
		// two different prices for the same rate: neither is trusted
		addSku(table, sku('E2 Instance Core running in Iowa', ['us-central1'], { nanos: 1 }));
		addSku(table, sku('E2 Instance Ram running in Iowa', ['us-central1'], { nanos: 1 }));
		const e2 = { name: 'e2-standard-2', guestCpus: 2, memoryMb: 8192 };
		expect(priceOf(table, e2, 'us-central1', 'OnDemand')).toBeNull();
	});

	it('lists offers with unknown prices when the Cloud Billing API is off, and still validates', async () => {
		catalogResponse = billingDisabled;
		const a = fresh();
		await expect(a.validate(creds())).resolves.toBeUndefined();
		expect(catalogRequests).toHaveLength(0);
		const offers = await a.listOffers(creds(), 'us-central1');
		expect(offers).toHaveLength(6);
		expect(offers.every((o) => o.hourly === null && o.spotHourly === null)).toBe(true);
	});

	it('lists unknown prices when the catalog can’t be read or makes no sense', async () => {
		for (const response of [
			() => Promise.reject(new Error('ECONNRESET')),
			async () => new Response('<html>oops</html>', { status: 502 }),
			async () => new Response('not json'),
			async () => json({ skus: 'many' }),
			async () => json({ skus: [] }),
			// a page token that never ends
			async () => json({ skus: CATALOG[0], nextPageToken: 'again' })
		]) {
			catalogResponse = response;
			const offers = await fresh().listOffers(creds(), 'us-central1');
			expect(offers.map((o) => o.hourly)).toEqual(offers.map(() => null));
		}
	});

	it('doesn’t keep listOffers waiting on a slow catalog, and uses it once it arrives', async () => {
		let answer!: () => void;
		const arrived = new Promise<void>((resolve) => (answer = resolve));
		catalogResponse = async () => {
			await arrived;
			catalogResponse = null;
			return catalogPage(catalogRequests.at(-1)!);
		};
		const a = fresh({ priceWaitMs: 5 });
		expect((await hourly('us-central1', a))['e2-standard-2']).toBeNull();
		answer();
		await vi.waitFor(() => expect(catalogRequests).toHaveLength(3));
		await vi.waitFor(async () =>
			expect((await hourly('us-central1', a))['e2-standard-2']).toBeCloseTo(
				2 * E2_CORE + 8 * E2_RAM,
				9
			)
		);
		expect(catalogRequests).toHaveLength(3);
	});

	it('keeps prices for a day, and retries a failed read after ten minutes', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-11-10T12:00:00Z'));
		const a = fresh();
		catalogResponse = billingDisabled;
		expect((await hourly('us-central1', a))['e2-micro']).toBeNull();
		expect(catalogRequests).toHaveLength(1);
		// the API is turned on, but the failure is remembered for a while
		catalogResponse = null;
		vi.setSystemTime(Date.now() + PRICES_RETRY_MS - 1000);
		expect((await hourly('us-central1', a))['e2-micro']).toBeNull();
		expect(catalogRequests).toHaveLength(1);
		vi.setSystemTime(Date.now() + 2000);
		expect((await hourly('us-central1', a))['e2-micro']).not.toBeNull();
		expect(catalogRequests).toHaveLength(3);

		// then the table serves every call for a day
		await hourly('europe-west2', a);
		vi.setSystemTime(Date.now() + PRICES_TTL_MS - 1000);
		await hourly('us-central1', a);
		expect(catalogRequests).toHaveLength(3);
		catalog = [
			[
				sku('E2 Instance Core running in Americas', AMERICAS, { nanos: 30_000_000 }),
				sku('E2 Instance Ram running in Americas', AMERICAS, { nanos: 4_000_000 })
			]
		];
		vi.setSystemTime(Date.now() + 2000);
		expect((await hourly('us-central1', a))['e2-standard-2']).toBeCloseTo(2 * 0.03 + 8 * 0.004, 9);
		expect(catalogRequests).toHaveLength(4);
	});

	it('rejects non-Google token_uri in service account keys and path traversal', async () => {
		const evilKey = JSON.stringify({
			...JSON.parse(keyJson()),
			token_uri: 'https://evil.example.com/token'
		});
		expect(() => gcpAdapter().credentials.parse(creds({ serviceAccountKey: evilKey }))).toThrow();
		await expect(adapter.validate(creds({ serviceAccountKey: evilKey }))).rejects.toThrow();
	});
});

// a real project: TRAMLINE_GCP_KEY_FILE (a service account JSON key) and TRAMLINE_GCP_REGION
describe.skipIf(!process.env.TRAMLINE_GCP_KEY_FILE)('GCP adapter against Google Cloud', () => {
	it('passes the conformance suite', { timeout: 15 * 60_000 }, async () => {
		const { readFileSync } = await import('node:fs');
		const steps = await conformance(gcpAdapter(), {
			credentials: {
				serviceAccountKey: readFileSync(process.env.TRAMLINE_GCP_KEY_FILE!, 'utf8'),
				network: 'default',
				image: 'projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64',
				diskGb: 20,
				openMeshPort: true
			},
			region: process.env.TRAMLINE_GCP_REGION ?? 'us-central1',
			offer: 'e2-micro',
			pollMs: 5_000
		});
		expect(steps).toContain('no orphans');
	});
});
