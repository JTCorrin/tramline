import { conformance, portSources, type NodeSpec } from '@tramline/adapter-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { ARM } from './client';
import { azureAdapter, offeredSize, vmName, type AzureCredentials } from './index';
import {
	AzurePrices,
	EGRESS_PER_GB,
	FAILURE_TTL_MS,
	PRICE_TTL_MS,
	PRICES_API,
	priceFilter
} from './prices';

/**
 * A fake Azure: Entra ID's token endpoint and enough of Resource Manager.
 * PUTs finish through an Azure-AsyncOperation URL and DELETEs through a
 * Location URL, each reporting "not yet" once, so waiting is exercised. A
 * NIC can't be deleted while a VM uses it, nor a public IP while a NIC does,
 * as in Azure; deleting a VM deletes its NIC and disk (deleteOption), and
 * the NIC's public IP when its reference says so. A PUT of a security group
 * replaces its rules, two rules in one can't have the same priority, and an
 * application security group can't be deleted while a NIC or a rule uses it.
 */

const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SECRET = 'abc~very-secret-value';
const SUB = '99999999-8888-7777-6666-555555555555';
const PREFIX = `${ARM}subscriptions/${SUB}`;

const creds = (overrides: Partial<AzureCredentials> = {}): AzureCredentials => ({
	tenantId: TENANT,
	clientId: CLIENT,
	clientSecret: SECRET,
	subscriptionId: SUB,
	resourceGroup: 'tramline',
	image: 'Canonical:ubuntu-24_04-lts:server:latest',
	diskGb: 30,
	openMeshPort: true,
	...overrides
});

interface Stored {
	name: string;
	location?: string;
	tags?: Record<string, string>;
	sku?: unknown;
	properties: Record<string, unknown>;
	managedBy?: string;
	/** A VM's power state; running when unset. */
	power?: string;
}

interface Rule {
	name: string;
	properties: {
		description?: string;
		priority?: number;
		direction?: string;
		sourceAddressPrefix?: string;
		sourceAddressPrefixes?: string[];
		destinationPortRange?: string;
		destinationPortRanges?: string[];
		destinationAddressPrefix?: string;
		destinationApplicationSecurityGroups?: { id: string }[];
	};
}

let resources: Map<string, Stored>;
let groups: Set<string>;
let operations: Map<string, { polls: number; error?: { code: string; message: string } }>;
let requests: string[];
/** VM restarts and starts asked for: `<vm> <action>`. */
let powerCalls: string[];
let tokenRequests: number;
let registered: Set<string>;
let unavailable: Set<string>;
let forbidden: boolean;
/** Answers a request, given as `PUT <path>`, instead of Azure. */
let intercept: ((request: string) => Response | null | void) | null;
let ipSeq: number;
/** The Retail Prices API: its items by region, how it fails, and what was asked of it. */
let priceItems: Record<string, unknown[]>;
let priceFailure: 'status' | 'network' | 'junk' | 'hang' | 'loop' | null;
let priceRequests: string[];

function reset() {
	priceItems = { eastus: PRICE_ITEMS };
	priceFailure = null;
	priceRequests = [];
	resources = new Map();
	groups = new Set();
	operations = new Map();
	requests = [];
	powerCalls = [];
	tokenRequests = 0;
	registered = new Set(['microsoft.compute', 'microsoft.network']);
	unavailable = new Set();
	forbidden = false;
	intercept = null;
	ipSeq = 0;
	// someone else's VM in the same group
	groups.add('tramline');
	resources.set('resourcegroups/tramline/providers/microsoft.compute/virtualmachines/theirs', {
		name: 'theirs',
		location: 'eastus',
		properties: { provisioningState: 'Succeeded' }
	});
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	Response.json(body, { status, headers });
const armError = (status: number, code: string, message: string) =>
	json({ error: { code, message } }, status);

let opSeq = 0;
function asyncOperation(error?: { code: string; message: string }) {
	const name = `op-${++opSeq}`;
	operations.set(name, { polls: 0, error });
	return `${PREFIX}/providers/Microsoft.Compute/locations/eastus/operations/${name}?api-version=2024-07-01`;
}

const SIZES = [
	{ name: 'Standard_D2s_v5', numberOfCores: 2, memoryInMB: 8192 },
	{ name: 'Standard_B1s', numberOfCores: 1, memoryInMB: 1024 },
	{ name: 'Standard_D2ps_v5', numberOfCores: 2, memoryInMB: 8192 },
	{ name: 'Standard_D32s_v5', numberOfCores: 32, memoryInMB: 131_072 },
	{ name: 'Standard_NC6s_v3', numberOfCores: 6, memoryInMB: 114_688 },
	{ name: 'Standard_DS1_v2', numberOfCores: 1, memoryInMB: 3584 },
	{ name: 'Standard_D2_v3', numberOfCores: 2, memoryInMB: 8192 },
	{ name: 'Standard_F2s_v2', numberOfCores: 2, memoryInMB: 4096 },
	{ name: 'Standard_B2s', numberOfCores: 2, memoryInMB: 4096 }
];

/** Items as the Retail Prices API returns them; trimmed to the fields it matters for. */
const price = (
	armSkuName: string,
	retailPrice: number,
	{
		sku = armSkuName,
		product = 'Virtual Machines Dsv5 Series',
		...rest
	}: { sku?: string; product?: string } & Record<string, unknown> = {}
) => ({
	currencyCode: 'USD',
	retailPrice,
	unitPrice: retailPrice,
	armRegionName: 'eastus',
	location: 'US East',
	effectiveStartDate: '2021-11-01T00:00:00Z',
	meterName: sku.replace('Standard_', '').replace('_', ' '),
	productName: product,
	skuName: sku,
	serviceName: 'Virtual Machines',
	unitOfMeasure: '1 Hour',
	type: 'Consumption',
	isPrimaryMeterRegion: true,
	armSkuName,
	...rest
});

const PRICE_ITEMS = [
	price('Standard_D2s_v5', 0.188, { product: 'Virtual Machines Dsv5 Series Windows' }),
	price('Standard_D2s_v5', 0.0752, {
		sku: 'Standard_D2s_v5 Low Priority',
		product: 'Virtual Machines Dsv5 Series Windows'
	}),
	price('Standard_D2s_v5', 0.039687, {
		sku: 'Standard_D2s_v5 Spot',
		product: 'Virtual Machines Dsv5 Series Windows'
	}),
	price('Standard_D2s_v5', 0.0192, { sku: 'Standard_D2s_v5 Low Priority' }),
	price('Standard_D2s_v5', 0.096),
	price('Standard_D2s_v5', 0.020266, { sku: 'Standard_D2s_v5 Spot' }),
	// the same size as a Cloud Services role costs more
	price('Standard_D2s_v5', 0.2, { product: 'Dsv5 Series Cloud Services' }),
	// a price that changed: the newer one counts, in either order
	price('Standard_F2s_v2', 0.09, { product: 'Virtual Machines FSv2 Series' }),
	price('Standard_F2s_v2', 0.0846, {
		product: 'Virtual Machines FSv2 Series',
		effectiveStartDate: '2024-01-01T00:00:00Z'
	}),
	price('Standard_F2s_v2', 0.02, {
		sku: 'Standard_F2s_v2 Spot',
		product: 'Virtual Machines FSv2 Series',
		effectiveStartDate: '2024-01-01T00:00:00Z'
	}),
	price('Standard_F2s_v2', 0.03, {
		sku: 'Standard_F2s_v2 Spot',
		product: 'Virtual Machines FSv2 Series'
	}),
	// B1s has no spot meter
	price('Standard_B1s', 0.0104, { sku: 'B1s', product: 'Virtual Machines BS Series' }),
	// not hourly, not USD, not consumption, or not a price at all: ignored
	price('Standard_B2s', 30, { product: 'Virtual Machines BS Series', unitOfMeasure: '1 Month' }),
	price('Standard_B2s', 0.04, { product: 'Virtual Machines BS Series', currencyCode: 'EUR' }),
	price('Standard_B2s', 0.03, {
		product: 'Virtual Machines BS Series',
		type: 'DevTestConsumption'
	}),
	price('Standard_B2s', 0.03, { product: 'Virtual Machines BS Series', type: 'Reservation' }),
	{ armSkuName: 'Standard_B2s', retailPrice: 'free' },
	null
];

/** Pages of two, linked like the real API (which adds :443 and $skip). */
function prices(url: URL): Response {
	priceRequests.push(url.href);
	expect(url.pathname).toBe('/api/retail/prices');
	expect(url.searchParams.get('api-version')).toBe('2023-01-01-preview');
	const filter = url.searchParams.get('$filter')!;
	const region = /armRegionName eq '([^']*)'/.exec(filter)?.[1] ?? '';
	expect(filter).toBe(priceFilter(region));
	if (priceFailure === 'status') return json({ Error: 'Service Unavailable' }, 503);
	if (priceFailure === 'network') throw new TypeError('fetch failed');
	if (priceFailure === 'junk') return new Response('<html>oops</html>', { status: 200 });
	const skip = Number(url.searchParams.get('$skip') ?? 0);
	const items = priceItems[region] ?? [];
	const next = new URL(url);
	next.port = '443';
	next.searchParams.set('$skip', String(priceFailure === 'loop' ? 0 : skip + 2));
	return json({
		BillingCurrency: 'USD',
		Items: items.slice(skip, skip + 2),
		NextPageLink: priceFailure === 'loop' || skip + 2 < items.length ? next.href : null,
		Count: Math.min(2, items.length - skip)
	});
}

const instanceView = (vm: Stored) => ({
	...vm,
	properties: {
		...vm.properties,
		instanceView: {
			statuses: [
				{ code: `ProvisioningState/${String(vm.properties.provisioningState).toLowerCase()}` },
				{ code: `PowerState/${vm.power ?? 'running'}` }
			]
		}
	}
});

async function handle(url: URL, init: RequestInit): Promise<Response> {
	const method = init.method ?? 'GET';
	if (url.origin === new URL(PRICES_API).origin) {
		expect(new Headers(init.headers).get('authorization')).toBeNull();
		if (priceFailure === 'hang') {
			return new Promise((_, reject) =>
				init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
			);
		}
		return prices(url);
	}
	if (url.origin === 'https://login.microsoftonline.com') {
		tokenRequests++;
		if (url.pathname !== `/${TENANT}/oauth2/v2.0/token`) {
			return json(
				{ error: 'invalid_request', error_description: `AADSTS90002: Tenant not found.` },
				400
			);
		}
		const form = new URLSearchParams(String(init.body));
		expect(form.get('scope')).toBe('https://management.azure.com/.default');
		expect(form.get('grant_type')).toBe('client_credentials');
		if (form.get('client_id') !== CLIENT) {
			return json(
				{ error: 'unauthorized_client', error_description: 'AADSTS700016: Application not found' },
				400
			);
		}
		if (form.get('client_secret') !== SECRET) {
			return json(
				{
					error: 'invalid_client',
					error_description: 'AADSTS7000215: Invalid client secret provided.\nTrace ID: x'
				},
				401
			);
		}
		return json({ access_token: 'eyJ.fake', expires_in: 3599, token_type: 'Bearer' });
	}
	expect(new Headers(init.headers).get('authorization')).toBe('Bearer eyJ.fake');
	expect(url.href.startsWith(PREFIX)).toBe(true);
	expect(url.searchParams.get('api-version')).toBeTruthy();
	const path = url.pathname.replace(`/subscriptions/${SUB}`, '').replace(/^\//, '').toLowerCase();
	requests.push(`${method} ${path}`);
	if (forbidden && method !== 'GET') {
		return armError(
			403,
			'AuthorizationFailed',
			`The client '${CLIENT}' does not have authorization to perform action.`
		);
	}
	const body = init.body ? JSON.parse(String(init.body)) : null;
	const answer = intercept?.(`${method} ${path}`);
	if (answer) return answer;

	if (path === '') return json({ subscriptionId: SUB, displayName: 'Lab', state: 'Enabled' });
	let m = path.match(/^providers\/(microsoft\.\w+)$/);
	if (m) {
		return json({ registrationState: registered.has(m[1]!) ? 'Registered' : 'NotRegistered' });
	}
	if (path === 'locations') {
		if (url.searchParams.get('page') === '2') {
			return json({
				value: [
					{ name: 'westeurope', displayName: 'West Europe', metadata: { regionType: 'Physical' } }
				]
			});
		}
		return json({
			value: [
				{ name: 'eastus', displayName: 'East US', metadata: { regionType: 'Physical' } },
				{ name: 'eastus2euap', displayName: 'East US 2 EUAP', metadata: { regionType: 'Logical' } }
			],
			nextLink: `${PREFIX}/locations?api-version=2022-12-01&page=2`
		});
	}
	m = path.match(/^providers\/microsoft\.compute\/locations\/([^/]+)\/vmsizes$/);
	if (m) {
		if (!['eastus', 'westeurope'].includes(m[1]!)) {
			return armError(
				400,
				'NoRegisteredProviderFound',
				`No registered resource provider for ${m[1]}`
			);
		}
		return json({ value: SIZES });
	}
	m = path.match(/^providers\/microsoft\.compute\/locations\/[^/]+\/operations\/(.+)$/);
	if (m) {
		const op = operations.get(m[1]!)!;
		op.polls++;
		if (op.polls < 2) return json({ status: 'InProgress' });
		return op.error ? json({ status: 'Failed', error: op.error }) : json({ status: 'Succeeded' });
	}
	m = path.match(/^providers\/microsoft\.compute\/locations\/[^/]+\/deletes\/(.+)$/);
	if (m) {
		const op = operations.get(m[1]!)!;
		op.polls++;
		return op.polls < 2 ? json(null, 202) : json(null, 200);
	}

	m = path.match(/^resourcegroups\/([^/]+)$/);
	if (m) {
		if (method === 'PUT') {
			groups.add(m[1]!);
			return json({ name: m[1], location: body.location }, 201);
		}
		return groups.has(m[1]!)
			? json({ name: m[1], location: 'eastus' })
			: armError(404, 'ResourceGroupNotFound', `Resource group '${m[1]}' could not be found.`);
	}
	m = path.match(/^resourcegroups\/([^/]+)\/providers\/(.+)$/);
	if (!m) return armError(501, 'Unexpected', `unexpected ${method} ${path}`);
	if (!groups.has(m[1]!)) {
		return armError(404, 'ResourceGroupNotFound', `Resource group '${m[1]}' could not be found.`);
	}
	const segments = m[2]!.split('/');
	if (segments.length === 2) {
		// a collection: microsoft.compute/virtualmachines
		const value = [...resources]
			.filter(
				([key]) =>
					key.startsWith(`${path}/`) && key.split('/').length === path.split('/').length + 1
			)
			.map(([, r]) => (segments[1] === 'virtualmachines' ? instanceView(r) : r));
		return json({ value });
	}
	const key = path;
	const found = resources.get(key);
	const name = segments.at(-1)!;
	const type = segments[1];

	if (method === 'POST' && type === 'virtualmachines' && ['restart', 'start'].includes(name)) {
		const vm = resources.get(key.split('/').slice(0, -1).join('/'));
		if (!vm) return armError(404, 'ResourceNotFound', 'The Resource was not found.');
		powerCalls.push(`${vm.name} ${name}`);
		vm.power = 'running';
		return json(null, 202, { 'azure-asyncoperation': asyncOperation() });
	}
	if (method === 'GET') {
		if (!found) return armError(404, 'ResourceNotFound', `The Resource '${name}' was not found.`);
		return json(url.searchParams.get('$expand') === 'instanceView' ? instanceView(found) : found);
	}
	if (method === 'PATCH') {
		if (!found) return armError(404, 'ResourceNotFound', `The Resource '${name}' was not found.`);
		found.tags = body.tags;
		return json(found);
	}
	if (type === 'networksecuritygroups' && segments[3] === 'securityrules') {
		const nsg = resources.get(key.split('/securityrules/')[0]!)!;
		const rules = nsg.properties.securityRules as Rule[];
		if (method === 'DELETE') {
			nsg.properties.securityRules = rules.filter((r) => r.name !== name);
			return json(null, rules.some((r) => r.name === name) ? 200 : 204);
		}
		const { properties } = body as Rule;
		const others = rules.filter((r) => r.name !== name);
		const conflict = others.find(
			(r) =>
				r.properties?.priority === properties.priority &&
				r.properties?.direction === properties.direction
		);
		if (conflict) {
			return armError(
				400,
				'SecurityRuleConflict',
				`Security rule ${name} conflicts with rule ${conflict.name}. Rules cannot have the same Priority and Direction.`
			);
		}
		expect(name.length).toBeLessThanOrEqual(80);
		expect(properties.description!.length).toBeLessThanOrEqual(140);
		expect(properties.priority).toBeGreaterThanOrEqual(100);
		expect(properties.priority).toBeLessThanOrEqual(4096);
		for (const { id } of properties.destinationApplicationSecurityGroups ?? []) {
			expect(resources.has(id.replace(`/subscriptions/${SUB}/`, '').toLowerCase())).toBe(true);
		}
		nsg.properties.securityRules = [...others, { name, properties }];
		return json({ name }, 201, { 'azure-asyncoperation': asyncOperation() });
	}
	if (method === 'PUT') {
		if (found?.location && found.location !== body.location) {
			return armError(409, 'InvalidResourceLocation', `${name} already exists in another location`);
		}
		const stored: Stored = {
			name,
			location: body.location,
			tags: body.tags,
			sku: body.sku,
			properties: { ...body.properties, provisioningState: 'Succeeded' }
		};
		if (type === 'publicipaddresses') stored.properties.ipAddress = `20.42.0.${++ipSeq}`;
		let error: { code: string; message: string } | undefined;
		if (type === 'virtualmachines') {
			const size = (body.properties.hardwareProfile as { vmSize: string }).vmSize;
			if (unavailable.has(size)) {
				error = {
					code: 'SkuNotAvailable',
					message: `The requested VM size ${size} is currently not available in location 'eastus'.`
				};
			}
			// Azure makes the OS disk, without the VM's tags
			const disk = (body.properties.storageProfile as { osDisk: { name: string } }).osDisk.name;
			resources.set(`resourcegroups/${m[1]}/providers/microsoft.compute/disks/${disk}`, {
				name: disk,
				location: body.location,
				managedBy: key,
				properties: {}
			});
		}
		resources.set(key, stored);
		return json(stored, 201, { 'azure-asyncoperation': asyncOperation(error) });
	}
	if (method === 'DELETE') {
		if (!found) return json(null, 204);
		const inUse = [...resources.values()].some(
			(r) => JSON.stringify(r.properties).includes(`/${name}"`) && r !== found
		);
		if (inUse && type !== 'virtualmachines') {
			return armError(400, 'InUseByAnotherResource', `${name} is in use`);
		}
		if (type === 'virtualmachines') deleteVm(key);
		else resources.delete(key);
		const op = `op-${++opSeq}`;
		operations.set(op, { polls: 0 });
		return json(null, 202, {
			location: `${PREFIX}/providers/Microsoft.Compute/locations/eastus/deletes/${op}?api-version=2024-07-01`
		});
	}
	return armError(501, 'Unexpected', `unexpected ${method} ${path}`);
}

/** Deletes a VM as Azure does, on a DELETE or a spot eviction, with what its deleteOptions take. */
function deleteVm(key: string) {
	const name = key.split('/').at(-1)!;
	resources.delete(key);
	for (const [k, r] of resources) {
		// deleteOption: Delete on the NIC and the OS disk
		if (k.endsWith(`/networkinterfaces/${name}-nic`)) {
			resources.delete(k);
			// deleteOption: Delete on the NIC's public IP
			const configs = r.properties.ipConfigurations as {
				properties: { publicIPAddress?: { id: string; properties?: { deleteOption?: string } } };
			}[];
			for (const config of configs) {
				const ip = config.properties.publicIPAddress;
				if (ip?.properties?.deleteOption !== 'Delete') continue;
				resources.delete(ip.id.replace(`/subscriptions/${SUB}/`, '').toLowerCase());
			}
		} else if (r.managedBy === key) resources.delete(k);
	}
}

const fetcher = (async (input: string | URL, init: RequestInit = {}) =>
	handle(new URL(String(input)), init)) as typeof fetch;

const adapter = azureAdapter({ fetch: fetcher, pollMs: 1 });

const spec = (overrides: Partial<NodeSpec> = {}): NodeSpec => ({
	name: 'azure-node',
	region: 'eastus',
	offer: 'Standard_B1s',
	install: {
		url: 'https://tramline.example.com',
		token: 'tljoin_abc',
		command: 'curl … | sudo sh'
	},
	userData: '#cloud-config',
	seedUrl: 'https://tramline.example.com/api/agent/v1/seed/x/',
	...overrides
});

const resource = (type: string, name: string) =>
	resources.get(`resourcegroups/tramline/providers/${type}/${name}`);

beforeEach(reset);

describe('Azure adapter', () => {
	it('passes the conformance suite', async () => {
		const steps = await conformance(adapter, {
			credentials: creds(),
			invalidCredentials: creds({ clientSecret: 'wrong' }),
			region: 'eastus',
			offer: 'Standard_B1s',
			pollMs: 1
		});
		expect(steps).toContain('no orphans');
		expect(steps).toContain('setPorts');
		// only the region's network, security groups, and someone else's VM, are left
		expect([...resources.keys()].sort()).toEqual([
			'resourcegroups/tramline/providers/microsoft.compute/virtualmachines/theirs',
			'resourcegroups/tramline/providers/microsoft.network/applicationsecuritygroups/tramline-edge-eastus',
			'resourcegroups/tramline/providers/microsoft.network/networksecuritygroups/tramline-eastus',
			'resourcegroups/tramline/providers/microsoft.network/virtualnetworks/tramline-eastus'
		]);
		expect(
			(
				resource('microsoft.network', 'networksecuritygroups/tramline-eastus')!.properties
					.securityRules as Rule[]
			).map((r) => r.name)
		).toEqual(['tramline-mesh', 'tramline-edge']);
	});

	it('checks the IDs before calling Azure, and fills in the defaults', () => {
		const schema = adapter.credentials;
		expect(schema.safeParse(creds({ clientId: 'my-app' })).success).toBe(false);
		expect(schema.safeParse(creds({ diskGb: 20 })).success).toBe(false);
		expect(schema.safeParse(creds({ image: 'ubuntu' })).success).toBe(false);
		expect(schema.safeParse(creds({ resourceGroup: 'ends.' })).success).toBe(false);
		const { resourceGroup, image, diskGb, openMeshPort, ...required } = creds();
		void [resourceGroup, image, diskGb, openMeshPort];
		expect(schema.parse(required)).toMatchObject({
			resourceGroup: 'tramline',
			image: 'Canonical:ubuntu-24_04-lts:server:latest',
			diskGb: 40,
			openMeshPort: true
		});
	});

	it('explains a wrong secret, client, tenant and an unregistered provider', async () => {
		await expect(adapter.validate(creds({ clientSecret: 'nope' }))).rejects.toThrow(
			/refused the client secret.*Value \(not its Secret ID\)/
		);
		await expect(
			adapter.validate(creds({ clientId: '00000000-0000-0000-0000-000000000000' }))
		).rejects.toThrow(/no app with that client ID/);
		await expect(adapter.validate(creds({ tenantId: 'contoso.example' }))).rejects.toThrow(
			/no tenant with that ID/
		);
		registered.delete('microsoft.network');
		await expect(adapter.validate(creds())).rejects.toThrow(/hasn’t registered Microsoft\.Network/);
	});

	it('signs in once and reuses the access token', async () => {
		const fresh = creds({ clientSecret: SECRET });
		await adapter.validate(fresh);
		const before = tokenRequests;
		await adapter.validate(fresh);
		await adapter.listRegions(fresh);
		expect(tokenRequests).toBe(before);
	});

	it('lists physical regions over every page', async () => {
		expect(await adapter.listRegions(creds())).toEqual([
			{ id: 'eastus', name: 'eastus (East US)' },
			{ id: 'westeurope', name: 'westeurope (West Europe)' }
		]);
	});

	it('offers general-purpose x86 sizes up to 16 vCPUs, smallest first', async () => {
		const offers = await adapter.listOffers(creds(), 'eastus');
		expect(offers.map((o) => o.id)).toEqual([
			'Standard_B1s',
			'Standard_B2s',
			'Standard_F2s_v2',
			'Standard_D2s_v5'
		]);
		expect(offers[0]).toMatchObject({ vcpus: 1, memoryMb: 1024, diskGb: 30, arch: 'amd64' });
		await expect(adapter.listOffers(creds(), 'moon')).rejects.toThrow(/no region called moon/);
		expect(offeredSize('Standard_E4as_v5')).toBe(true);
		expect(offeredSize('Standard_B2als_v2')).toBe(true);
		expect(offeredSize('Standard_D2ps_v5')).toBe(false);
		expect(offeredSize('Standard_D2_v3')).toBe(false);
	});

	describe('prices', () => {
		let clock: number;
		// each gets its own cache and clock
		const fresh = () =>
			azureAdapter({ fetch: fetcher, pollMs: 1, now: () => clock, priceTimeoutMs: 50 });
		const byId = async (a: ReturnType<typeof fresh>, region = 'eastus') =>
			Object.fromEntries((await a.listOffers(creds(), region)).map((o) => [o.id, o]));
		beforeEach(() => {
			clock = Date.parse('2026-11-10T12:00:00Z');
		});

		it('prices each size from its Linux on-demand and spot meters, over every page', async () => {
			const table = await new AzurePrices({ fetch: fetcher }).forRegion('eastus');
			expect(Object.fromEntries(table!)).toEqual({
				Standard_D2s_v5: { hourly: 0.096, spotHourly: 0.020266 },
				// the newer of two prices for the same meter
				Standard_F2s_v2: { hourly: 0.0846, spotHourly: 0.02 },
				Standard_B1s: { hourly: 0.0104, spotHourly: null }
				// Standard_B2s has only a monthly, a euro, a Dev/Test, a reservation and a broken price
			});
			// 18 items in pages of two
			expect(priceRequests).toHaveLength(9);
			expect(new URL(priceRequests[1]!).searchParams.get('$skip')).toBe('2');
		});

		it('puts the on-demand and spot prices on each offer', async () => {
			const a = fresh();
			expect(a.capabilities.spot).toBe(true);
			const offers = await byId(a);
			expect(offers['Standard_D2s_v5']).toMatchObject({
				hourly: 0.096,
				spotHourly: 0.020266,
				egressPerGb: EGRESS_PER_GB
			});
			expect(offers['Standard_F2s_v2']).toMatchObject({ hourly: 0.0846, spotHourly: 0.02 });
			// no spot meter, so no spot price
			expect(offers['Standard_B1s']).toMatchObject({ hourly: 0.0104, spotHourly: null });
			expect(offers['Standard_B2s']).toMatchObject({ hourly: null, spotHourly: null });
			expect(EGRESS_PER_GB).toBe(0.087);
		});

		it.each(['status', 'network', 'junk', 'hang', 'loop'] as const)(
			'lists the sizes without prices when the API fails (%s)',
			async (failure) => {
				priceFailure = failure;
				const a = fresh();
				const offers = await a.listOffers(creds(), 'eastus');
				expect(offers.map((o) => o.id)).toEqual([
					'Standard_B1s',
					'Standard_B2s',
					'Standard_F2s_v2',
					'Standard_D2s_v5'
				]);
				for (const offer of offers) {
					expect(offer).toMatchObject({ hourly: null, spotHourly: null });
				}
				// a link back to the first page is followed only so far
				if (failure === 'loop') expect(priceRequests).toHaveLength(50);
				await expect(a.validate(creds())).resolves.toBeUndefined();
				const prices = new AzurePrices({ fetch: fetcher, priceTimeoutMs: 50 });
				expect(await prices.forRegion('eastus')).toBeNull();
			}
		);

		it('lists the sizes without prices when the region has none', async () => {
			const offers = await byId(fresh(), 'westeurope');
			expect(offers['Standard_D2s_v5']).toMatchObject({ hourly: null, spotHourly: null });
			expect(priceRequests).toHaveLength(1);
		});

		it('keeps a region’s prices for a day, and fetches each region once at a time', async () => {
			const a = fresh();
			await Promise.all([byId(a), byId(a)]);
			expect(priceRequests).toHaveLength(9);
			clock += PRICE_TTL_MS - 1;
			expect((await byId(a))['Standard_D2s_v5']!.hourly).toBe(0.096);
			expect(priceRequests).toHaveLength(9);

			// another region is its own entry
			await byId(a, 'westeurope');
			expect(priceRequests).toHaveLength(10);

			priceItems.eastus = [price('Standard_D2s_v5', 0.1)];
			clock += 2;
			expect((await byId(a))['Standard_D2s_v5']!.hourly).toBe(0.1);
			expect(priceRequests).toHaveLength(11);
		});

		it('waits ten minutes before asking again after a failure', async () => {
			const a = fresh();
			priceFailure = 'status';
			await byId(a);
			await byId(a);
			expect(priceRequests).toHaveLength(1);
			priceFailure = null;
			clock += FAILURE_TTL_MS - 1;
			expect((await byId(a))['Standard_D2s_v5']!.hourly).toBeNull();
			expect(priceRequests).toHaveLength(1);
			clock += 2;
			expect((await byId(a))['Standard_D2s_v5']!.hourly).toBe(0.096);
			expect(priceRequests).toHaveLength(10);
		});
	});

	it('creates a tagged VM with its address in cloud-init, no password and no usable SSH key', async () => {
		groups.clear();
		const node = await adapter.createNode(creds(), spec());
		expect(node).toEqual({
			id: 'azure-node',
			name: 'azure-node',
			region: 'eastus',
			status: 'provisioning',
			address: '20.42.0.1',
			instructions: null
		});
		expect(groups.has('tramline')).toBe(true);

		const nsg = resource('microsoft.network', 'networksecuritygroups/tramline-eastus')!;
		expect(nsg.properties.securityRules).toEqual([
			expect.objectContaining({
				name: 'tramline-mesh',
				properties: expect.objectContaining({
					protocol: 'Udp',
					destinationPortRange: '51820',
					access: 'Allow',
					direction: 'Inbound'
				})
			})
		]);
		const vnet = resource('microsoft.network', 'virtualnetworks/tramline-eastus')!;
		expect(JSON.stringify(vnet.properties)).toContain('networkSecurityGroups/tramline-eastus');

		const ip = resource('microsoft.network', 'publicipaddresses/azure-node-ip')!;
		expect(ip).toMatchObject({ tags: { tramline: 'node' }, sku: { name: 'Standard' } });
		const vm = resource('microsoft.compute', 'virtualmachines/azure-node')!;
		expect(vm.tags).toEqual({ tramline: 'node' });
		const properties = vm.properties as {
			hardwareProfile: unknown;
			storageProfile: { imageReference: unknown; osDisk: Record<string, unknown> };
			osProfile: {
				customData: string;
				adminPassword?: string;
				linuxConfiguration: {
					disablePasswordAuthentication: boolean;
					ssh: { publicKeys: { keyData: string }[] };
				};
			};
			securityProfile: unknown;
			diagnosticsProfile: unknown;
		};
		expect(properties.hardwareProfile).toEqual({ vmSize: 'Standard_B1s' });
		expect(properties.storageProfile.imageReference).toEqual({
			publisher: 'Canonical',
			offer: 'ubuntu-24_04-lts',
			sku: 'server',
			version: 'latest'
		});
		expect(properties.storageProfile.osDisk).toMatchObject({
			diskSizeGB: 30,
			deleteOption: 'Delete'
		});
		expect(properties.securityProfile).toMatchObject({ securityType: 'TrustedLaunch' });
		expect(properties.diagnosticsProfile).toEqual({ bootDiagnostics: { enabled: true } });
		const userData = Buffer.from(properties.osProfile.customData, 'base64').toString();
		expect(userData).toMatch(/^#cloud-config/);
		expect(userData).toContain("--token 'tljoin_abc'");
		expect(userData).toContain('ADDRESS=$(echo 20.42.0.1 || true)');
		expect(properties.osProfile.adminPassword).toBeUndefined();
		expect(properties.osProfile.linuxConfiguration.disablePasswordAuthentication).toBe(true);
		expect(properties.osProfile.linuxConfiguration.ssh.publicKeys[0]!.keyData).toMatch(
			/^ssh-rsa AAAAB3NzaC1yc2E[A-Za-z0-9+/=]+ tramline-no-login$/
		);
		// the OS disk is tagged afterwards, so it's cleaned up too
		expect(resource('microsoft.compute', 'disks/azure-node-disk')!.tags).toEqual({
			tramline: 'node'
		});

		expect(await adapter.getNode(creds(), 'azure-node')).toMatchObject({
			status: 'running',
			address: '20.42.0.1'
		});
	});

	it('makes a spot VM that Azure deletes on eviction, with its NIC, address and disk', async () => {
		await adapter.createNode(creds(), spec({ offer: 'Standard_D2s_v5', spot: true }));
		const vm = resource('microsoft.compute', 'virtualmachines/azure-node')!;
		expect(vm.properties).toMatchObject({
			hardwareProfile: { vmSize: 'Standard_D2s_v5' },
			priority: 'Spot',
			evictionPolicy: 'Delete',
			billingProfile: { maxPrice: -1 },
			networkProfile: {
				networkInterfaces: [
					expect.objectContaining({ properties: { primary: true, deleteOption: 'Delete' } })
				]
			}
		});
		const nic = resource('microsoft.network', 'networkinterfaces/azure-node-nic')!;
		expect(nic.properties.ipConfigurations).toEqual([
			expect.objectContaining({
				properties: expect.objectContaining({
					publicIPAddress: {
						id: `/subscriptions/${SUB}/resourceGroups/tramline/providers/Microsoft.Network/publicIPAddresses/azure-node-ip`,
						properties: { deleteOption: 'Delete' }
					}
				})
			})
		]);

		// Azure takes it back: nothing is left, and the node is gone
		deleteVm('resourcegroups/tramline/providers/microsoft.compute/virtualmachines/azure-node');
		expect([...resources.keys()].filter((k) => k.includes('azure-node'))).toEqual([]);
		expect(await adapter.getNode(creds(), 'azure-node')).toBeNull();
		expect(await adapter.listNodes(creds())).toEqual([]);
		await expect(adapter.destroyNode(creds(), 'azure-node')).resolves.toBeUndefined();
	});

	it('makes an on-demand VM without spot settings, whose address outlives an outside delete', async () => {
		await adapter.createNode(creds(), spec({ offer: 'Standard_D2s_v5' }));
		const vm = resource('microsoft.compute', 'virtualmachines/azure-node')!;
		for (const field of ['priority', 'evictionPolicy', 'billingProfile']) {
			expect(vm.properties).not.toHaveProperty(field);
		}
		const nic = resource('microsoft.network', 'networkinterfaces/azure-node-nic')!;
		const [config] = nic.properties.ipConfigurations as {
			properties: { publicIPAddress: Record<string, unknown> };
		}[];
		expect(config!.properties.publicIPAddress).not.toHaveProperty('properties');

		// as before: destroyNode, not Azure, removes the address
		deleteVm('resourcegroups/tramline/providers/microsoft.compute/virtualmachines/azure-node');
		expect(resource('microsoft.network', 'publicipaddresses/azure-node-ip')).toBeDefined();
		await adapter.destroyNode(creds(), 'azure-node');
		expect([...resources.keys()].filter((k) => k.includes('azure-node'))).toEqual([]);
	});

	it('adds the mesh rule to an existing security group, keeping its rules, and can leave it closed', async () => {
		resources.set(
			'resourcegroups/tramline/providers/microsoft.network/networksecuritygroups/tramline-eastus',
			{
				name: 'tramline-eastus',
				properties: { securityRules: [{ name: 'their-rule' }] }
			}
		);
		await adapter.createNode(creds(), spec());
		const nsg = resource('microsoft.network', 'networksecuritygroups/tramline-eastus')!;
		expect((nsg.properties.securityRules as { name: string }[]).map((r) => r.name)).toEqual([
			'their-rule',
			'tramline-mesh'
		]);

		await adapter.createNode(
			creds({ openMeshPort: false }),
			spec({ region: 'westeurope', name: 'b' })
		);
		expect(
			resource('microsoft.network', 'networksecuritygroups/tramline-westeurope')!.properties
				.securityRules
		).toEqual([]);
	});

	it('cleans up everything when the size isn’t available', async () => {
		unavailable.add('Standard_D2s_v5');
		await expect(adapter.createNode(creds(), spec({ offer: 'Standard_D2s_v5' }))).rejects.toThrow(
			/isn’t available in this region.*Try another size or region/
		);
		expect([...resources.keys()].filter((k) => k.includes('azure-node'))).toEqual([]);
	});

	it('won’t reuse a name, and only lists and destroys VMs it created', async () => {
		await adapter.createNode(creds(), spec());
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/already has a VM called azure-node/
		);
		expect((await adapter.listNodes(creds())).map((n) => [n.id, n.address])).toEqual([
			['azure-node', '20.42.0.1']
		]);
		expect(await adapter.getNode(creds(), 'theirs')).toBeNull();
		await expect(adapter.destroyNode(creds(), 'theirs')).rejects.toThrow(/left alone/);
		expect(resource('microsoft.compute', 'virtualmachines/theirs')).toBeDefined();
		expect(await adapter.listNodes(creds({ resourceGroup: 'empty' }))).toEqual([]);
	});

	it('restarts VMs it created, and starts one that is deallocated', async () => {
		await adapter.createNode(creds(), spec());
		await adapter.restart!(creds(), 'azure-node');
		resource('microsoft.compute', 'virtualmachines/azure-node')!.power = 'deallocated';
		await adapter.restart!(creds(), 'azure-node');
		expect(powerCalls).toEqual(['azure-node restart', 'azure-node start']);
		await expect(adapter.restart!(creds(), 'theirs')).rejects.toThrow(/left alone/);
		await expect(adapter.restart!(creds(), 'gone')).rejects.toThrow(/There is no VM gone/);
		expect(powerCalls).toHaveLength(2);
	});

	it('says which role is missing when it can’t create things', async () => {
		forbidden = true;
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/Give the app the Contributor role/
		);
	});

	it('opens TCP 80 and 443 to an edge VM’s NIC only, through an application security group', async () => {
		await adapter.createNode(creds(), spec());
		const nicGroups = () =>
			(
				resource('microsoft.network', 'networkinterfaces/azure-node-nic')!.properties
					.ipConfigurations as { properties: { applicationSecurityGroups?: { id: string }[] } }[]
			)[0]!.properties.applicationSecurityGroups ?? [];
		const asgId = `/subscriptions/${SUB}/resourceGroups/tramline/providers/Microsoft.Network/applicationSecurityGroups/tramline-edge-eastus`;

		await adapter.setEdge!(creds(), 'azure-node', true);
		expect(nicGroups()).toEqual([{ id: asgId }]);
		expect(
			resource('microsoft.network', 'applicationsecuritygroups/tramline-edge-eastus')
		).toMatchObject({
			location: 'eastus',
			tags: { tramline: 'network' }
		});
		const rules = resource('microsoft.network', 'networksecuritygroups/tramline-eastus')!.properties
			.securityRules as { name: string; properties: Record<string, unknown> }[];
		expect(rules.map((r) => r.name)).toEqual(['tramline-mesh', 'tramline-edge']);
		expect(rules[1]!.properties).toMatchObject({
			protocol: 'Tcp',
			sourceAddressPrefix: '*',
			destinationApplicationSecurityGroups: [{ id: asgId }],
			destinationPortRanges: ['80', '443'],
			access: 'Allow',
			direction: 'Inbound'
		});
		// the rule is for the group, not the whole region's subnet
		expect(rules[1]!.properties.destinationAddressPrefix).toBeUndefined();

		// opening again changes nothing
		const before = requests.length;
		await adapter.setEdge!(creds(), 'azure-node', true);
		expect(requests.slice(before).filter((r) => !r.startsWith('GET'))).toEqual([]);

		await adapter.setEdge!(creds(), 'azure-node', false);
		expect(nicGroups()).toEqual([]);
		const after = requests.length;
		await adapter.setEdge!(creds(), 'azure-node', false);
		expect(requests.slice(after).filter((r) => !r.startsWith('GET'))).toEqual([]);

		// a VM that's gone has nothing to close, and can't be opened
		await adapter.setEdge!(creds(), 'gone', false);
		await expect(adapter.setEdge!(creds(), 'gone', true)).rejects.toThrow(/There is no VM gone/);
	});

	it('only touches VMs and groups it created', async () => {
		resources.set(
			'resourcegroups/tramline/providers/microsoft.network/networkinterfaces/theirs-nic',
			{
				name: 'theirs-nic',
				location: 'eastus',
				properties: { ipConfigurations: [] }
			}
		);
		await expect(adapter.setEdge!(creds(), 'theirs', true)).rejects.toThrow(/left alone/);

		await adapter.createNode(creds(), spec());
		const nsgKey =
			'resourcegroups/tramline/providers/microsoft.network/networksecuritygroups/tramline-eastus';
		const nsg = resources.get(nsgKey)!;
		resources.set(nsgKey, { ...nsg, tags: {} });
		await expect(adapter.setEdge!(creds(), 'azure-node', true)).rejects.toThrow(
			/security group tramline-eastus is missing or wasn't created by Tramline/
		);
		resources.set(nsgKey, nsg);
		const asgKey =
			'resourcegroups/tramline/providers/microsoft.network/applicationsecuritygroups/tramline-edge-eastus';
		resources.set(asgKey, { ...resources.get(asgKey)!, tags: {} });
		await expect(adapter.setEdge!(creds(), 'azure-node', true)).rejects.toThrow(
			/application security group tramline-edge-eastus wasn't created by Tramline/
		);
	});

	it('names VMs the way Azure allows', () => {
		expect(vmName('azure-node')).toBe('azure-node');
		expect(vmName('GPU_Box.1')).toBe('gpu-box-1');
		expect(vmName('1st')).toBe('tl-1st');
		expect(vmName('a'.repeat(70))).toHaveLength(50);
		const started = performance.now();
		expect(vmName(`a${'-'.repeat(100_000)}b`)).toBe('a-b');
		expect(performance.now() - started).toBeLessThan(100);
	});

	it('rejects invalid regions and non-canonical node IDs instead of colliding via vmName', async () => {
		await expect(adapter.listOffers(creds(), '../evil')).rejects.toThrow('Invalid Azure region');
		await expect(adapter.getNode(creds(), 'A_B/../../x')).rejects.toThrow(
			"isn't a valid Azure VM ID"
		);
		await expect(adapter.destroyNode(creds(), 'UPPER_CASE')).rejects.toThrow(
			"isn't a valid Azure VM ID"
		);
	});
});

describe('public ports on Azure', () => {
	const ANYONE = ['0.0.0.0/0'];
	const mail = { port: 25, allow: ANYONE };
	const imaps = { port: 993, allow: ANYONE };
	const admin = { port: 9443, allow: ['203.0.113.7', '198.51.100.0/24'] };
	const PORT_RULE = /securityrules\/tramline-ports-/;

	const nsg = (region = 'eastus') =>
		resource('microsoft.network', `networksecuritygroups/tramline-${region}`)!;
	const rules = (region = 'eastus') => nsg(region).properties.securityRules as Rule[];
	const asg = (name: string) =>
		resource('microsoft.network', `applicationsecuritygroups/tramline-ports-${name}`);
	const asgId = (name: string) =>
		`/subscriptions/${SUB}/resourceGroups/tramline/providers/Microsoft.Network/applicationSecurityGroups/tramline-ports-${name}`;
	const own = (name: string, region = 'eastus') =>
		rules(region).filter((r) => r.name.startsWith(`tramline-ports-${name}-`));
	/** The application security groups a machine's NIC is in. */
	const memberOf = (name: string) =>
		(
			resource('microsoft.network', `networkinterfaces/${name}-nic`)!.properties
				.ipConfigurations as { properties: { applicationSecurityGroups?: { id: string }[] } }[]
		)[0]!.properties.applicationSecurityGroups?.map((g) => g.id) ?? [];
	/** What the internet can connect to on a machine, as `25 *`. */
	const open = (name: string, region = 'eastus') =>
		rules(region)
			.filter(
				(r) =>
					r.properties.destinationAddressPrefix === '*' ||
					r.properties.destinationApplicationSecurityGroups?.some((g) =>
						memberOf(name).includes(g.id)
					)
			)
			.flatMap(({ properties: p }) =>
				(p.destinationPortRanges ?? [p.destinationPortRange]).flatMap((port) =>
					(p.sourceAddressPrefixes ?? [p.sourceAddressPrefix]).map((from) => `${port} ${from}`)
				)
			)
			.sort();
	const create = (name = 'azure-node', region = 'eastus') =>
		adapter.createNode(creds(), spec({ name, region }));
	const set = (name: string, ports: Parameters<typeof portSources>[0]) =>
		adapter.setPorts!(creds(), name, ports);
	const changesSince = (start: number) => requests.slice(start).filter((r) => !r.startsWith('GET'));

	it('opens ports to one machine through a group and rules of its own', async () => {
		await create();
		await create('other');
		await set('azure-node', [mail, admin, imaps]);
		expect(asg('azure-node')).toMatchObject({ location: 'eastus', tags: { tramline: 'node' } });
		expect(memberOf('azure-node')).toEqual([asgId('azure-node')]);
		expect(open('other')).toEqual(['51820 *']);
		// a rule for each list of who may connect
		expect(own('azure-node').map((r) => r.properties)).toEqual([
			expect.objectContaining({
				protocol: 'Tcp',
				access: 'Allow',
				direction: 'Inbound',
				priority: 2000,
				sourceAddressPrefix: '*',
				destinationPortRanges: ['25', '993'],
				destinationApplicationSecurityGroups: [{ id: asgId('azure-node') }]
			}),
			expect.objectContaining({
				priority: 2001,
				sourceAddressPrefixes: ['198.51.100.0/24', '203.0.113.7/32'],
				destinationPortRanges: ['9443']
			})
		]);

		// asked again, nothing changes
		const start = requests.length;
		await set('azure-node', [admin, imaps, mail]);
		expect(changesSince(start)).toEqual([]);
	});

	it('changes addresses and drops a port without closing the ones that stay', async () => {
		await create();
		await set('azure-node', [mail, imaps, admin]);
		const seen: string[][] = [];
		intercept = () => void seen.push(open('azure-node'));
		await set('azure-node', [mail, { ...admin, allow: ['203.0.113.8', '203.0.113.0/24'] }]);
		// an address inside a listed block adds nothing
		expect(open('azure-node')).toEqual(['25 *', '51820 *', '9443 203.0.113.0/24']);
		for (const now of seen) {
			expect(now).toContain('25 *');
			expect(now.some((r) => r.startsWith('9443'))).toBe(true);
		}
	});

	it('closes them all by leaving the group, and deletes it with its rules', async () => {
		await create();
		await set('azure-node', [mail, admin]);
		await set('azure-node', []);
		expect(memberOf('azure-node')).toEqual([]);
		expect(own('azure-node')).toEqual([]);
		expect(asg('azure-node')).toBeUndefined();
		const start = requests.length;
		await set('azure-node', []);
		expect(changesSince(start)).toEqual([]);
	});

	it('leaves the edge ports alone, whichever comes first', async () => {
		await create();
		await set('azure-node', [mail]);
		await adapter.setEdge!(creds(), 'azure-node', true);
		expect(open('azure-node')).toEqual(['25 *', '443 *', '51820 *', '80 *']);
		await set('azure-node', []);
		expect(open('azure-node')).toEqual(['443 *', '51820 *', '80 *']);
		await set('azure-node', [imaps]);
		await adapter.setEdge!(creds(), 'azure-node', false);
		expect(open('azure-node')).toEqual(['51820 *', '993 *']);
	});

	it('puts a rule someone changed right again, at its priority', async () => {
		await create();
		await set('azure-node', [mail]);
		const [made] = structuredClone(own('azure-node'));
		own('azure-node')[0]!.properties.destinationPortRanges = ['22', '25'];
		await set('azure-node', [mail]);
		expect(own('azure-node')).toEqual([made]);
	});

	it.each([
		['the group', /^PUT .*applicationsecuritygroups/],
		['a rule', /^PUT .*securityrules/],
		['the NIC', /^PUT .*networkinterfaces/],
		['deleting a rule', /^DELETE .*securityrules/],
		['deleting the group', /^DELETE .*applicationsecuritygroups/]
	])('finishes on a retry when %s fails part-way', async (_what, request) => {
		await create();
		const attempt = async (ports: Parameters<typeof portSources>[0]) => {
			let failed = false;
			intercept = (r) => {
				if (failed || !request.test(r)) return;
				failed = true;
				return armError(500, 'InternalServerError', 'An error occurred.');
			};
			const result = await set('azure-node', ports).then(
				() => 'done',
				(error: Error) => error.message
			);
			expect(result).toBe(failed ? 'Azure: An error occurred.' : 'done');
			await set('azure-node', ports);
		};
		await attempt([mail, admin]);
		expect(open('azure-node')).toHaveLength(4);
		await attempt([mail]);
		expect(open('azure-node')).toEqual(['25 *', '51820 *']);
		await attempt([]);
		expect(open('azure-node')).toEqual(['51820 *']);
		expect(own('azure-node')).toEqual([]);
		expect(asg('azure-node')).toBeUndefined();
	});

	it('gives each rule a priority of its own when machines change at the same time', async () => {
		const names = ['a', 'b', 'c'];
		for (const name of names) await create(name);
		await Promise.all(names.map((name) => set(name, [mail, admin])));
		const priorities = rules().map((r) => r.properties.priority);
		expect(new Set(priorities).size).toBe(7);
		expect(requests.filter((r) => /^PUT/.test(r) && PORT_RULE.test(r))).toHaveLength(6);
		await Promise.all([set('a', []), set('b', [mail]), set('c', [mail, imaps])]);
		expect(open('a')).toEqual(['51820 *']);
		expect(open('b')).toEqual(['25 *', '51820 *']);
		expect(open('c')).toEqual(['25 *', '51820 *', '993 *']);
	});

	it('tells a machine’s rules from those of one whose name starts the same', async () => {
		for (const name of ['a', 'a-0123456789ab']) {
			await create(name);
			await set(name, [mail]);
		}
		await set('a', []);
		expect(open('a-0123456789ab')).toEqual(['25 *', '51820 *']);
		expect(own('a-0123456789ab')).toHaveLength(1);
	});

	it('takes the next priority when another takes it first, and waits while Azure is busy', async () => {
		await create();
		let busy = 2;
		let taken = false;
		intercept = (r) => {
			if (!r.startsWith('PUT') || !PORT_RULE.test(r)) return;
			if (busy-- > 0) return armError(409, 'AnotherOperationInProgress', 'Another operation…');
			if (taken) return;
			taken = true;
			rules().push({ name: 'their-rule', properties: { priority: 2000, direction: 'Inbound' } });
		};
		await set('azure-node', [mail]);
		expect(own('azure-node')[0]!.properties.priority).toBe(2001);
		expect(rules().map((r) => r.name)).toContain('their-rule');
	});

	it('says so when no priority is left', async () => {
		await create();
		for (let priority = 2000; priority <= 4096; priority++) {
			rules().push({ name: `r${priority}`, properties: { priority, direction: 'Inbound' } });
		}
		await expect(set('azure-node', [mail])).rejects.toThrow(/no priority left/);
		expect(memberOf('azure-node')).toEqual([]);
	});

	it('keeps other machines’ rules when nodes are created at the same time', async () => {
		// the region's first two nodes: only one may make the security group
		await Promise.all([create('a'), create('b')]);
		await set('a', [mail]);
		await Promise.all([create('c'), create('d')]);
		const made = requests.filter((r) => r.endsWith('networksecuritygroups/tramline-eastus'));
		expect(made.filter((r) => r.startsWith('PUT'))).toHaveLength(1);
		expect(open('a')).toEqual(['25 *', '51820 *']);
	});

	it('leaves machines, groups and rules it didn’t create alone', async () => {
		resources.set(
			'resourcegroups/tramline/providers/microsoft.network/networkinterfaces/theirs-nic',
			{ name: 'theirs-nic', location: 'eastus', properties: { ipConfigurations: [] } }
		);
		await expect(set('theirs', [mail])).rejects.toThrow(/left alone/);
		await expect(set('theirs', [])).rejects.toThrow(/left alone/);

		await create();
		await set('azure-node', [mail]);
		const group = asg('azure-node')!;
		group.tags = {};
		for (const ports of [[mail], []]) {
			await expect(set('azure-node', ports)).rejects.toThrow(
				/application security group tramline-ports-azure-node wasn't created by Tramline/
			);
		}
		group.tags = { tramline: 'node' };

		// someone else's rule for the machine's group: ours still go when closing
		const theirs = {
			name: 'web',
			properties: {
				priority: 300,
				direction: 'Inbound',
				destinationApplicationSecurityGroups: [{ id: asgId('azure-node') }]
			}
		};
		rules().push(theirs);
		for (const ports of [[mail], []]) {
			await expect(set('azure-node', ports)).rejects.toThrow(
				/rule web in the security group tramline-eastus wasn't created by Tramline/
			);
		}
		expect(open('azure-node')).toEqual(['51820 *']);
		expect(own('azure-node')).toEqual([]);
		expect(rules()).toContain(theirs);

		nsg().properties.securityRules = [];
		nsg().tags = {};
		await expect(set('azure-node', [mail])).rejects.toThrow(
			/tramline-eastus is missing or wasn't created by Tramline, so public ports/
		);
	});

	it('closes a machine that is gone, but can’t open it', async () => {
		await set('gone', []);
		await expect(set('gone', [mail])).rejects.toThrow(/There is no VM gone/);
	});

	it('says which role is missing', async () => {
		await create();
		forbidden = true;
		await expect(set('azure-node', [mail])).rejects.toThrow(/Give the app the Contributor role/);
	});

	it('deletes the rules and the group with the machine, also after an eviction', async () => {
		for (const name of ['a', 'b']) {
			await create(name);
			await set(name, [mail]);
		}
		await adapter.destroyNode(creds(), 'a');
		expect(asg('a')).toBeUndefined();
		expect(own('a')).toEqual([]);
		expect(open('b')).toEqual(['25 *', '51820 *']);

		// evicted: a new machine of the same name doesn't get what the old one had open
		const evict = (name: string) =>
			deleteVm(`resourcegroups/tramline/providers/microsoft.compute/virtualmachines/${name}`);
		evict('b');
		await create('b');
		expect(open('b')).toEqual(['51820 *']);
		await set('b', [imaps]);
		expect(open('b')).toEqual(['51820 *', '993 *']);

		// nor one of the same name in another region
		evict('b');
		resources.delete('resourcegroups/tramline/providers/microsoft.network/publicipaddresses/b-ip');
		await create('b', 'westeurope');
		await set('b', [mail]);
		expect(own('b')).toEqual([]);
		expect(open('b', 'westeurope')).toEqual(['25 *', '51820 *']);

		evict('b');
		await adapter.destroyNode(creds(), 'b');
		expect(asg('b')).toBeUndefined();
		expect(own('b', 'westeurope')).toEqual([]);
	});

	it('refuses a port nobody may connect to, and an address that isn’t one', () => {
		expect(() => portSources([{ port: 25, allow: [] }])).toThrow(/nobody allowed/);
		expect(() => portSources([{ port: 25, allow: ['example.com'] }])).toThrow(/isn't an IPv4/);
	});
});

// a real subscription: TRAMLINE_AZURE_TENANT, _CLIENT, _SECRET, _SUBSCRIPTION and _REGION
describe.skipIf(!process.env.TRAMLINE_AZURE_SECRET)('Azure adapter against Azure', () => {
	it('passes the conformance suite', { timeout: 20 * 60_000 }, async () => {
		const steps = await conformance(azureAdapter(), {
			credentials: creds({
				tenantId: process.env.TRAMLINE_AZURE_TENANT!,
				clientId: process.env.TRAMLINE_AZURE_CLIENT!,
				clientSecret: process.env.TRAMLINE_AZURE_SECRET!,
				subscriptionId: process.env.TRAMLINE_AZURE_SUBSCRIPTION!,
				resourceGroup: 'tramline-conformance'
			}),
			region: process.env.TRAMLINE_AZURE_REGION ?? 'eastus',
			offer: 'Standard_B1s',
			pollMs: 5_000
		});
		expect(steps).toContain('no orphans');
	});
});
