import { conformance, type NodeSpec } from '@tramline/adapter-sdk';
import { createHash, createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { endpoint } from './client';
import {
	instanceName,
	KEY_PAIR,
	launchScript,
	lightsailAdapter,
	MESH_RULE,
	METADATA_ADDRESS,
	toOffers,
	type Bundle,
	type LightsailCredentials,
	type PortInfo
} from './index';
import { EGRESS_PER_GB, hourlyPrice } from './pricing';

/**
 * A fake Lightsail API that checks every request's SigV4 signature (computed
 * here on its own, not with the signer's code) and keeps instances, their
 * port rules and metadata options, and key pairs. A new instance opens TCP
 * 22 and 80, as Lightsail does, and goes pending → running one GetInstance
 * at a time; a deleted one is gone at once. Answers page like Lightsail's,
 * with nextPageToken.
 */

const KEY = 'AKIAIOSFODNN7EXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const NOW = new Date('2026-12-06T12:00:00Z');

const creds = (overrides: Partial<LightsailCredentials> = {}): LightsailCredentials => ({
	accessKeyId: KEY,
	secretAccessKey: SECRET,
	...overrides
});

interface Instance {
	name: string;
	region: string;
	zone: string;
	state: string;
	tags: { key: string; value?: string }[];
	ports: PortInfo[];
	request: Record<string, unknown>;
	metadata: Record<string, unknown> | null;
	/** GetInstance calls left before it runs; -1 never. */
	pendingFor: number;
}

let instances: Instance[];
let keyPairs: {
	region: string;
	name: string;
	publicKey: string;
	tags: { key: string; value?: string }[];
}[];
let calls: { region: string; action: string; body: Record<string, unknown> }[];
let denied: Set<string>;
let full: Set<string>;
let failedZones: Set<string>;
let offRegions: Set<string>;
let failNext: Map<string, number>;
let startsAfter: number;
let serverErrors: Map<string, number>;
let stopsInstead: boolean;
let failReason: string;
/** The next port change is answered with a failed operation. */
let portsFail: boolean;
let keyRace: boolean;
let noUbuntu: boolean;

const DEFAULT_PORTS: PortInfo[] = [
	{
		fromPort: 22,
		toPort: 22,
		protocol: 'tcp',
		cidrs: ['0.0.0.0/0'],
		cidrListAliases: ['lightsail-connect']
	},
	{ fromPort: 80, toPort: 80, protocol: 'tcp', cidrs: ['0.0.0.0/0'] }
];

function reset() {
	instances = [
		{
			name: 'theirs',
			region: 'us-east-1',
			zone: 'us-east-1a',
			state: 'running',
			tags: [{ key: 'owner', value: 'someone' }],
			ports: [...DEFAULT_PORTS],
			request: {},
			metadata: null,
			pendingFor: 0
		}
	];
	keyPairs = [];
	calls = [];
	denied = new Set();
	full = new Set();
	failedZones = new Set();
	offRegions = new Set();
	failNext = new Map();
	startsAfter = 1;
	serverErrors = new Map();
	stopsInstead = false;
	failReason = 'Insufficient capacity';
	portsFail = false;
	keyRace = false;
	noUbuntu = false;
}

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { 'content-type': 'application/x-amz-json-1.1' }
	});
const lightsailError = (type: string, message: string, status = 400) =>
	json({ __type: type, message, code: 'Error' }, status);

/** SigV4 on its own, from the AWS documentation's steps. */
function expectedSignature(headers: Headers, body: string, host: string, region: string) {
	const sha = (v: string) => createHash('sha256').update(v).digest('hex');
	const mac = (k: string | Buffer, v: string) => createHmac('sha256', k).update(v).digest();
	const signed = ['content-type', 'host', 'x-amz-date', 'x-amz-target'];
	const date = headers.get('x-amz-date')!;
	const lines = signed.map((name) => `${name}:${name === 'host' ? host : headers.get(name)}`);
	const canonical = `POST\n/\n\n${lines.join('\n')}\n\n${signed.join(';')}\n${sha(body)}`;
	const scope = `${date.slice(0, 8)}/${region}/lightsail/aws4_request`;
	const key = mac(
		mac(mac(mac(`AWS4${SECRET}`, date.slice(0, 8)), region), 'lightsail'),
		'aws4_request'
	);
	return createHmac('sha256', key)
		.update(`AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha(canonical)}`)
		.digest('hex');
}

const REGIONS = [
	{ name: 'us-east-1', displayName: 'Virginia', zones: ['us-east-1b', 'us-east-1a', 'us-east-1c'] },
	{ name: 'eu-west-2', displayName: 'London', zones: ['eu-west-2a'] },
	{ name: 'ap-southeast-2', displayName: 'Sydney', zones: ['ap-southeast-2a'] }
];

/** Bundles as GetBundles gives them, over two pages. */
const BUNDLES: Bundle[][] = [
	[
		{
			bundleId: 'nano_ipv6_3_0',
			name: 'Nano',
			cpuCount: 2,
			ramSizeInGb: 0.5,
			diskSizeInGb: 20,
			transferPerMonthInGb: 1024,
			price: 3.5,
			isActive: true,
			supportedPlatforms: ['LINUX_UNIX'],
			publicIpv4AddressCount: 0
		},
		{
			bundleId: 'nano_3_0',
			name: 'Nano',
			cpuCount: 2,
			ramSizeInGb: 0.5,
			diskSizeInGb: 20,
			transferPerMonthInGb: 1024,
			price: 5,
			isActive: true,
			supportedPlatforms: ['LINUX_UNIX'],
			publicIpv4AddressCount: 1
		},
		{
			bundleId: 'nano_win_3_0',
			name: 'Nano',
			cpuCount: 2,
			ramSizeInGb: 0.5,
			diskSizeInGb: 30,
			transferPerMonthInGb: 1024,
			price: 9.5,
			isActive: true,
			supportedPlatforms: ['WINDOWS'],
			publicIpv4AddressCount: 1
		},
		{
			bundleId: 'nano_2_0',
			name: 'Nano',
			cpuCount: 1,
			ramSizeInGb: 0.5,
			diskSizeInGb: 20,
			transferPerMonthInGb: 1024,
			price: 3.5,
			isActive: false,
			supportedPlatforms: ['LINUX_UNIX'],
			publicIpv4AddressCount: 1
		}
	],
	[
		{
			bundleId: 'small_3_0',
			name: 'Small',
			cpuCount: 2,
			ramSizeInGb: 2,
			diskSizeInGb: 60,
			transferPerMonthInGb: 3072,
			price: 12,
			isActive: true,
			supportedPlatforms: ['LINUX_UNIX'],
			publicIpv4AddressCount: 1
		},
		{
			bundleId: 'micro_3_0',
			name: 'Micro',
			cpuCount: 2,
			ramSizeInGb: 1,
			diskSizeInGb: 40,
			transferPerMonthInGb: 2048,
			price: 7,
			isActive: true,
			supportedPlatforms: ['LINUX_UNIX'],
			publicIpv4AddressCount: 1
		},
		{
			bundleId: '2xlarge_3_0',
			name: '2XLarge',
			cpuCount: 16,
			ramSizeInGb: 64,
			diskSizeInGb: 1280,
			transferPerMonthInGb: 8192,
			price: 384,
			isActive: true,
			supportedPlatforms: ['LINUX_UNIX'],
			publicIpv4AddressCount: 1
		},
		{
			bundleId: '4xlarge_3_0',
			name: '4XLarge',
			cpuCount: 32,
			ramSizeInGb: 128,
			diskSizeInGb: 1280,
			transferPerMonthInGb: 9216,
			price: 884,
			isActive: true,
			supportedPlatforms: ['LINUX_UNIX'],
			publicIpv4AddressCount: 1
		}
	]
];

const BLUEPRINTS = [
	[
		{
			blueprintId: 'wordpress',
			name: 'WordPress',
			group: 'wordpress',
			type: 'app',
			isActive: true,
			platform: 'LINUX_UNIX',
			version: '6.7'
		},
		{
			blueprintId: 'ubuntu_22_04',
			name: 'Ubuntu',
			group: 'ubuntu_22',
			type: 'os',
			isActive: true,
			platform: 'LINUX_UNIX',
			version: '22.04 LTS'
		}
	],
	[
		{
			blueprintId: 'ubuntu_24_04_old',
			name: 'Ubuntu',
			group: 'ubuntu_24',
			type: 'os',
			isActive: false,
			platform: 'LINUX_UNIX',
			version: '24.04 LTS'
		},
		{
			blueprintId: 'ubuntu_24_04',
			name: 'Ubuntu',
			group: 'ubuntu_24',
			type: 'os',
			isActive: true,
			platform: 'LINUX_UNIX',
			version: '24.04 LTS'
		},
		{
			blueprintId: 'windows_server_2022',
			name: 'Windows Server 2022',
			group: 'windows_2022',
			type: 'os',
			isActive: true,
			platform: 'WINDOWS',
			version: '2022'
		}
	]
];

const instanceJson = (i: Instance) => ({
	name: i.name,
	arn: `arn:aws:lightsail:${i.region}:123456789012:Instance/${i.name}`,
	location: { regionName: i.region, availabilityZone: i.zone },
	state: { code: 16, name: i.state },
	...(i.state === 'running' ? { publicIpAddress: '198.51.100.7' } : {}),
	tags: i.tags,
	// with what Lightsail adds when it lists a rule, and its other sources empty
	networking: {
		ports: i.ports.map((p) => ({
			cidrs: [],
			ipv6Cidrs: [],
			cidrListAliases: [],
			...p,
			accessFrom: p.cidrs?.includes('0.0.0.0/0') ? 'Anywhere (0.0.0.0/0)' : 'Custom',
			accessType: 'public',
			commonName: '',
			accessDirection: 'inbound'
		}))
	},
	metadataOptions: i.metadata ?? { httpTokens: 'optional', httpPutResponseHopLimit: 1 }
});

const operation = (status = 'Succeeded', extra: Record<string, unknown> = {}) => ({
	id: 'op-1',
	status,
	isTerminal: true,
	...extra
});

async function handle(url: URL, init: RequestInit): Promise<Response> {
	const region = url.hostname.match(/^lightsail\.([a-z0-9-]+)\.amazonaws\.com$/)![1]!;
	expect(url.pathname).toBe('/');
	const body = String(init.body);
	const headers = new Headers(init.headers);
	expect(headers.get('content-type')).toBe('application/x-amz-json-1.1');
	const auth = headers.get('authorization')!;
	const credential = auth.match(/Credential=([^/]+)\/(\d{8})\/([^/]+)\/lightsail\/aws4_request,/)!;
	expect(credential[2]).toBe('20261206');
	expect(credential[3]).toBe(region);
	expect(auth).toContain('SignedHeaders=content-type;host;x-amz-date;x-amz-target,');
	if (credential[1] !== KEY) {
		return lightsailError(
			'UnrecognizedClientException',
			'The security token included in the request is invalid.'
		);
	}
	if (auth.split('Signature=')[1] !== expectedSignature(headers, body, url.host, region)) {
		return lightsailError(
			'InvalidSignatureException',
			'The request signature we calculated does not match the signature you provided.'
		);
	}
	const target = headers.get('x-amz-target')!;
	expect(target).toMatch(/^Lightsail_20161128\./);
	const action = target.split('.')[1]!;
	const params = JSON.parse(body) as Record<string, unknown>;
	calls.push({ region, action, body: params });
	if (offRegions.has(region)) {
		return lightsailError(
			'UnrecognizedClientException',
			'The security token included in the request is invalid.'
		);
	}
	if (denied.has(action)) {
		return lightsailError(
			'AccessDeniedException',
			`User: arn:aws:iam::123456789012:user/tramline is not authorized to perform: lightsail:${action}.`
		);
	}
	const errors = serverErrors.get(action) ?? 0;
	if (errors > 0) {
		serverErrors.set(action, errors - 1);
		return lightsailError('ServiceException', 'Internal error', 500);
	}
	const failures = failNext.get(action) ?? 0;
	if (failures > 0) {
		failNext.set(action, failures - 1);
		return lightsailError('OperationFailureException', `${action} failed for a test`);
	}
	const page = <T>(pages: T[][], field: string) => {
		const n = params.pageToken ? Number(params.pageToken) : 0;
		return json({
			[field]: pages[n],
			...(n + 1 < pages.length ? { nextPageToken: String(n + 1) } : {})
		});
	};
	const instance = (name: unknown) => instances.find((i) => i.region === region && i.name === name);
	const missing = (what: string, name: unknown) =>
		lightsailError('NotFoundException', `The ${what} does not exist: ${String(name)}`);

	switch (action) {
		case 'GetRegions':
			expect(region).toBe('us-east-1');
			return json({
				regions: REGIONS.map((r) => ({
					name: r.name,
					displayName: r.displayName,
					continentCode: 'XX',
					...(params.includeAvailabilityZones
						? { availabilityZones: r.zones.map((z) => ({ zoneName: z, state: 'available' })) }
						: {})
				}))
			});
		case 'GetBundles':
			expect(params.includeInactive).toBe(false);
			return page(BUNDLES, 'bundles');
		case 'GetBlueprints':
			return page(noUbuntu ? BLUEPRINTS.slice(0, 1) : BLUEPRINTS, 'blueprints');
		case 'GetInstances': {
			const here = instances.filter((i) => i.region === region).map(instanceJson);
			// one a page, to show paging
			const n = params.pageToken ? Number(params.pageToken) : 0;
			return json({
				instances: here.slice(n, n + 1),
				...(n + 1 < here.length ? { nextPageToken: String(n + 1) } : {})
			});
		}
		case 'GetInstance': {
			const found = instance(params.instanceName);
			if (!found) return missing('Instance', params.instanceName);
			if (found.state === 'pending' && found.pendingFor >= 0 && found.pendingFor-- === 0) {
				found.state = stopsInstead ? 'stopped' : 'running';
			}
			return json({ instance: instanceJson(found) });
		}
		case 'GetKeyPair': {
			const found = keyPairs.find((k) => k.region === region && k.name === params.keyPairName);
			if (!found) return missing('KeyPair', params.keyPairName);
			return json({ keyPair: { name: found.name, tags: found.tags } });
		}
		case 'ImportKeyPair': {
			if (keyRace) {
				// another create imported it a moment ago
				keyPairs.push({
					region,
					name: KEY_PAIR,
					publicKey: 'ssh-rsa AAAA other',
					tags: [{ key: 'tramline', value: 'key' }]
				});
			}
			if (keyPairs.some((k) => k.region === region && k.name === params.keyPairName)) {
				return lightsailError('InvalidInputException', 'The KeyPair already exists');
			}
			keyPairs.push({
				region,
				name: String(params.keyPairName),
				publicKey: String(params.publicKeyBase64),
				tags: []
			});
			return json({ operation: operation() });
		}
		case 'TagResource': {
			const found = keyPairs.find((k) => k.region === region && k.name === params.resourceName);
			if (!found) return missing('KeyPair', params.resourceName);
			found.tags.push(...(params.tags as { key: string; value: string }[]));
			return json({ operations: [operation()] });
		}
		case 'CreateInstances': {
			const zone = String(params.availabilityZone);
			if (full.has(zone)) {
				return lightsailError(
					'OperationFailureException',
					`We currently do not have sufficient capacity in the Availability Zone you requested (${zone}).`
				);
			}
			const name = (params.instanceNames as string[])[0]!;
			if (instance(name)) return lightsailError('InvalidInputException', `${name} already exists`);
			instances.push({
				name,
				region,
				zone,
				state: failedZones.has(zone) ? 'stopped' : 'pending',
				tags: (params.tags as { key: string; value: string }[]) ?? [],
				ports: [...DEFAULT_PORTS],
				request: params,
				metadata: null,
				pendingFor: startsAfter
			});
			if (failedZones.has(zone)) {
				return json({
					operations: [
						operation('Failed', {
							errorCode: 'InsufficientCapacity',
							errorDetails: `${failReason} in ${zone}`
						})
					]
				});
			}
			return json({ operations: [operation('Started')] });
		}
		case 'PutInstancePublicPorts': {
			const found = instance(params.instanceName);
			if (!found) return missing('Instance', params.instanceName);
			const rules = params.portInfos as PortInfo[];
			for (const rule of rules) {
				// a request holds what PortInfo has, and nothing GetInstance adds to it
				expect(Object.keys(rule).join()).toMatch(
					/^fromPort,toPort,protocol(,cidrs)?(,ipv6Cidrs)?(,cidrListAliases)?$/
				);
			}
			if (rules.reduce((sum, r) => sum + (r.cidrs?.length ?? 0), 0) > 60) {
				return lightsailError('InvalidInputException', 'Too many rules');
			}
			if (portsFail) {
				portsFail = false;
				return json({ operation: operation('Failed', { errorDetails: 'try again' }) });
			}
			found.ports = [...rules];
			return json({ operation: operation() });
		}
		case 'OpenInstancePublicPorts': {
			const found = instance(params.instanceName);
			if (!found) return missing('Instance', params.instanceName);
			const rule = params.portInfo as PortInfo;
			if (!found.ports.some((p) => p.protocol === rule.protocol && p.fromPort === rule.fromPort)) {
				found.ports.push(rule);
			}
			return json({ operation: operation() });
		}
		case 'CloseInstancePublicPorts': {
			const found = instance(params.instanceName);
			if (!found) return missing('Instance', params.instanceName);
			const rule = params.portInfo as PortInfo;
			found.ports = found.ports.filter(
				(p) => !(p.protocol === rule.protocol && p.fromPort === rule.fromPort)
			);
			return json({ operation: operation() });
		}
		case 'UpdateInstanceMetadataOptions': {
			const found = instance(params.instanceName);
			if (!found) return missing('Instance', params.instanceName);
			found.metadata = params;
			return json({ operation: operation() });
		}
		case 'RebootInstance':
		case 'StartInstance': {
			const found = instance(params.instanceName);
			if (!found) return missing('Instance', params.instanceName);
			found.state = 'running';
			return json({ operations: [operation()] });
		}
		case 'DeleteInstance': {
			const found = instance(params.instanceName);
			if (!found) return missing('Instance', params.instanceName);
			instances = instances.filter((i) => i !== found);
			return json({ operations: [operation()] });
		}
		default:
			return lightsailError('UnknownOperationException', `Unknown operation ${action}`, 404);
	}
}

const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) =>
	handle(new URL(String(input)), init)) as typeof fetch;

const adapter = lightsailAdapter({
	fetch: fetcher,
	now: () => NOW,
	pollMs: 1,
	readyTimeoutMs: 200
});

const spec = (overrides: Partial<NodeSpec> = {}): NodeSpec => ({
	name: 'edge-1',
	region: 'us-east-1',
	offer: 'nano_3_0',
	install: {
		url: 'https://tramline.example.com',
		token: 'tljoin_abc',
		command: 'curl … | sudo sh'
	},
	userData: '#cloud-config',
	seedUrl: 'https://tramline.example.com/api/agent/v1/seed/x/',
	...overrides
});

const actions = () => calls.map((c) => c.action);
/** An instance's rules: `tcp/25 0.0.0.0/0`. */
const open = (name: string) =>
	instances
		.find((i) => i.name === name)!
		.ports.map((p) => `${p.protocol}/${p.fromPort} ${(p.cidrs ?? []).join(' ')}`);
const MESH = 'udp/51820 0.0.0.0/0';
const EDGE = ['tcp/80 0.0.0.0/0', 'tcp/443 0.0.0.0/0'];
const mail = { port: 25, allow: ['0.0.0.0/0'] };
const admin = { port: 9443, allow: ['203.0.113.7', '198.51.100.0/24'] };
const puts = () => actions().filter((a) => a === 'PutInstancePublicPorts').length;
const ours = () => instances.filter((i) => i.name !== 'theirs');

beforeEach(reset);

describe('Lightsail adapter', () => {
	it('passes the conformance suite', async () => {
		const steps = await conformance(adapter, {
			credentials: creds(),
			invalidCredentials: creds({ secretAccessKey: 'x'.repeat(40) }),
			region: 'us-east-1',
			pollMs: 1
		});
		expect(steps).toContain('setEdge');
		expect(steps).toContain('setPorts');
		expect(steps).toContain('no orphans');
		expect(instances.map((i) => i.name)).toEqual(['theirs']);
	});

	it('checks the key’s shape before calling AWS', () => {
		const schema = adapter.credentials;
		expect(schema.safeParse(creds({ accessKeyId: 'my-key' })).success).toBe(false);
		expect(schema.safeParse(creds({ secretAccessKey: 'short' })).success).toBe(false);
		expect(schema.parse({ accessKeyId: ` ${KEY} `, secretAccessKey: SECRET })).toEqual(creds());
		expect(adapter.capabilities).toMatchObject({
			spot: false,
			gpus: false,
			edgePorts: true,
			publicPorts: true,
			diskResize: false
		});
	});

	it('explains an unknown key, a wrong secret and a missing permission', async () => {
		await expect(adapter.validate(creds({ accessKeyId: 'AKIAEXAMPLE000000000' }))).rejects.toThrow(
			/doesn’t recognise that access key/
		);
		await expect(adapter.validate(creds({ secretAccessKey: 'y'.repeat(40) }))).rejects.toThrow(
			/refused the secret access key/
		);
		denied.add('GetInstances');
		await expect(adapter.validate(creds())).rejects.toThrow(
			/not authorized to perform: lightsail:GetInstances\. Attach the policy in docs\/adapters\/lightsail\.md/
		);
	});

	it('lists regions with where they are', async () => {
		expect(await adapter.listRegions(creds())).toEqual([
			{ id: 'ap-southeast-2', name: 'ap-southeast-2 (Sydney)' },
			{ id: 'eu-west-2', name: 'eu-west-2 (London)' },
			{ id: 'us-east-1', name: 'us-east-1 (Virginia)' }
		]);
	});

	it('offers active Linux bundles with IPv4 up to 16 vCPUs over every page, leaving out IPv6-only ones', async () => {
		const offers = await adapter.listOffers(creds(), 'us-east-1');
		expect(offers.map((o) => o.id)).toEqual(['nano_3_0', 'micro_3_0', 'small_3_0', '2xlarge_3_0']);
		expect(offers[0]).toEqual({
			id: 'nano_3_0',
			region: 'us-east-1',
			name: 'Nano (nano_3_0)',
			vcpus: 2,
			memoryMb: 512,
			diskGb: 20,
			arch: 'amd64',
			gpu: null,
			// Lightsail's published $0.0067 an hour for the $5 plan
			hourly: 0.00672,
			spotHourly: null,
			egressPerGb: 0.09,
			includedEgressGb: 1024
		});
		expect(calls.filter((c) => c.action === 'GetBundles').map((c) => c.body.pageToken)).toEqual([
			undefined,
			'1'
		]);
		await expect(adapter.listOffers(creds(), 'xx-nowhere-1')).rejects.toThrow(
			/no Lightsail region called xx-nowhere-1/
		);
	});

	it('prices by the hour up to the monthly price, with the region’s overage rate and the included transfer', async () => {
		expect(hourlyPrice(5)).toBe(0.00672);
		expect(hourlyPrice(384)).toBe(0.516129);
		// never more than the monthly price over an average month
		expect(hourlyPrice(5)! * 730).toBeLessThanOrEqual(5);
		expect(hourlyPrice(undefined)).toBeNull();
		expect(hourlyPrice(-1)).toBeNull();
		const sydney = await adapter.listOffers(creds(), 'ap-southeast-2');
		expect(sydney[0]).toMatchObject({ egressPerGb: 0.17, includedEgressGb: 1024 });
		expect(EGRESS_PER_GB['us-east-1']).toBe(0.09);
		const unknown = toOffers(
			[{ ...BUNDLES[0]![1]!, transferPerMonthInGb: undefined, price: undefined }],
			'xx-new-1'
		);
		expect(unknown[0]).toMatchObject({ hourly: null, egressPerGb: null, includedEgressGb: null });
	});

	it('drops IPv6-only bundles even when the API leaves out the address count', () => {
		const ipv6 = { ...BUNDLES[0]![0]!, publicIpv4AddressCount: undefined };
		const ipv4 = { ...BUNDLES[0]![1]!, publicIpv4AddressCount: undefined };
		expect(toOffers([ipv6, ipv4], 'us-east-1').map((o) => o.id)).toEqual(['nano_3_0']);
	});

	it('creates a tagged Ubuntu 24.04 instance with a key nobody holds, and only the mesh port open', async () => {
		const node = await adapter.createNode(creds(), spec());
		expect(node).toEqual({
			id: 'us-east-1/edge-1',
			name: 'edge-1',
			region: 'us-east-1',
			status: 'running',
			address: '198.51.100.7',
			instructions: null
		});
		const [instance] = ours();
		expect(instance!.request).toEqual({
			instanceNames: ['edge-1'],
			// the first zone by name, though the API listed another first
			availabilityZone: 'us-east-1a',
			blueprintId: 'ubuntu_24_04',
			bundleId: 'nano_3_0',
			userData: launchScript(spec().install),
			keyPairName: KEY_PAIR,
			ipAddressType: 'ipv4',
			tags: [{ key: 'tramline', value: 'node' }]
		});
		// SSH and HTTP, which Lightsail opened, are closed
		expect(instance!.ports).toEqual([
			{ fromPort: 51820, toPort: 51820, protocol: 'udp', cidrs: ['0.0.0.0/0'] }
		]);
		expect(instance!.metadata).toMatchObject({
			httpEndpoint: 'enabled',
			httpTokens: 'required',
			httpPutResponseHopLimit: 1
		});
		// a public key only, imported once and tagged
		expect(keyPairs).toEqual([
			{
				region: 'us-east-1',
				name: KEY_PAIR,
				publicKey: expect.stringMatching(/^ssh-rsa AAAA[A-Za-z0-9+/=]+ tramline-no-login$/),
				tags: [{ key: 'tramline', value: 'key' }]
			}
		]);
		await adapter.createNode(creds(), spec({ name: 'edge-2' }));
		expect(actions().filter((a) => a === 'ImportKeyPair')).toHaveLength(1);
	});

	it('hands Lightsail a shell script that enrolls with the address from the metadata service', () => {
		const script = launchScript(spec().install);
		const lines = script.split('\n');
		expect(lines[0]).toBe('#!/bin/sh');
		expect(script).not.toContain('#cloud-config');
		expect(script).toContain(METADATA_ADDRESS);
		expect(script).toContain("--token 'tljoin_abc'");
		// the heredoc ends once, after the whole script
		expect(lines.filter((line) => line === 'TRAMLINE_ENROLL')).toHaveLength(1);
		expect(lines.slice(-3)).toEqual([
			'chmod 700 /run/tramline-enroll.sh',
			'sh /run/tramline-enroll.sh',
			''
		]);
	});

	it('tries the next availability zone when one is full, and says when all are', async () => {
		full.add('us-east-1a');
		await adapter.createNode(creds(), spec());
		expect(ours().map((i) => i.zone)).toEqual(['us-east-1b']);

		full.add('us-east-1b');
		full.add('us-east-1c');
		await expect(adapter.createNode(creds(), spec({ name: 'edge-2' }))).rejects.toThrow(
			/No availability zone in us-east-1 can run a nano_3_0 right now \(We currently do not have sufficient capacity/
		);
	});

	it('removes an instance whose create failed in a zone, and tries the next', async () => {
		failedZones.add('us-east-1a');
		const node = await adapter.createNode(creds(), spec());
		expect(node.id).toBe('us-east-1/edge-1');
		expect(ours().map((i) => i.zone)).toEqual(['us-east-1b']);
		expect(calls.filter((c) => c.action === 'DeleteInstance')).toHaveLength(1);
	});

	it('deletes what it made when a create fails part-way', async () => {
		failNext.set('PutInstancePublicPorts', 1);
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/PutInstancePublicPorts failed/
		);
		expect(ours()).toEqual([]);

		denied.add('UpdateInstanceMetadataOptions');
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/not authorized/);
		expect(ours()).toEqual([]);
		denied.clear();

		// one that never starts
		startsAfter = -1;
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/didn’t start within/);
		expect(ours()).toEqual([]);

		// a create refused for another reason stops at once
		failNext.set('CreateInstances', 1);
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(/CreateInstances failed/);
		expect(calls.filter((c) => c.action === 'CreateInstances')).toHaveLength(4);
	});

	it('won’t reuse a name, an IPv6-only size, or a key pair it didn’t make', async () => {
		await expect(adapter.createNode(creds(), spec({ name: 'theirs' }))).rejects.toThrow(
			/already has a Lightsail instance called theirs/
		);
		await expect(adapter.createNode(creds(), spec({ offer: 'nano_ipv6_3_0' }))).rejects.toThrow(
			/no public IPv4 address/
		);
		keyPairs.push({
			region: 'us-east-1',
			name: KEY_PAIR,
			publicKey: 'ssh-rsa AAAA someone',
			tags: []
		});
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/key pair tramline-no-login in us-east-1 wasn't created by Tramline/
		);
		expect(ours()).toEqual([]);
	});

	it('only lists, deletes and changes instances it created', async () => {
		await adapter.createNode(creds(), spec());
		expect((await adapter.listNodes(creds())).map((n) => n.id)).toEqual(['us-east-1/edge-1']);
		expect(await adapter.getNode(creds(), 'us-east-1/theirs')).toBeNull();
		await expect(adapter.destroyNode(creds(), 'us-east-1/theirs')).rejects.toThrow(
			/theirs wasn't created by Tramline/
		);
		await expect(adapter.setEdge!(creds(), 'us-east-1/theirs', true)).rejects.toThrow(
			/theirs wasn't created by Tramline/
		);
		expect(instances.find((i) => i.name === 'theirs')!.ports).toEqual(DEFAULT_PORTS);
		await expect(adapter.getNode(creds(), 'not an id')).rejects.toThrow(
			/isn't a Lightsail instance ID/
		);
	});

	it('reboots instances it created, and starts one that has stopped', async () => {
		const node = await adapter.createNode(creds(), spec());
		const machine = instances.find((i) => `${i.region}/${i.name}` === node.id)!;
		machine.state = 'running';
		await adapter.restart!(creds(), node.id);
		machine.state = 'stopped';
		await adapter.restart!(creds(), node.id);
		expect(machine.state).toBe('running');
		expect(calls.map((c) => c.action).filter((a) => /Reboot|Start/.test(a))).toEqual([
			'RebootInstance',
			'StartInstance'
		]);
		await expect(adapter.restart!(creds(), 'us-east-1/theirs')).rejects.toThrow(
			/theirs wasn't created by Tramline/
		);
		await expect(adapter.restart!(creds(), 'us-east-1/gone')).rejects.toThrow(
			/There is no Lightsail instance/
		);
	});

	it('opens TCP 80 and 443 to an edge instance and closes them, leaving the mesh port and others', async () => {
		const node = await adapter.createNode(creds(), spec());
		const [instance] = ours();
		instance!.ports.push({
			fromPort: 8443,
			toPort: 8443,
			protocol: 'tcp',
			cidrs: ['203.0.113.0/24']
		});
		await adapter.setEdge!(creds(), node.id, true);
		await adapter.setEdge!(creds(), node.id, true);
		expect(instance!.ports.map((p) => `${p.protocol}/${p.fromPort}`)).toEqual([
			'udp/51820',
			'tcp/8443',
			'tcp/80',
			'tcp/443'
		]);
		// the second call found them open
		expect(actions().filter((a) => a === 'OpenInstancePublicPorts')).toHaveLength(2);
		await adapter.setEdge!(creds(), node.id, false);
		await adapter.setEdge!(creds(), node.id, false);
		expect(instance!.ports.map((p) => `${p.protocol}/${p.fromPort}`)).toEqual([
			'udp/51820',
			'tcp/8443'
		]);
		expect(actions().filter((a) => a === 'CloseInstancePublicPorts')).toHaveLength(2);

		await adapter.destroyNode(creds(), node.id);
		await adapter.setEdge!(creds(), node.id, false);
		await expect(adapter.setEdge!(creds(), node.id, true)).rejects.toThrow(/no Lightsail instance/);
	});

	it('opens public ports to one instance, next to the mesh port', async () => {
		const node = await adapter.createNode(creds(), spec());
		const other = await adapter.createNode(creds(), spec({ name: 'edge-2' }));

		// two instances at once don't get in each other's way
		await Promise.all([
			adapter.setPorts!(creds(), node.id, [admin, mail]),
			adapter.setPorts!(creds(), other.id, [{ port: 993, allow: ['203.0.113.200/24'] }])
		]);
		const both = [MESH, 'tcp/25 0.0.0.0/0', 'tcp/9443 198.51.100.0/24 203.0.113.7/32'];
		expect(open('edge-1')).toEqual(both);
		expect(open('edge-2')).toEqual([MESH, 'tcp/993 203.0.113.0/24']);

		// again changes nothing, also when Lightsail lists it its own way
		const before = puts();
		const reversed = { ...admin, allow: [...admin.allow].reverse() };
		await adapter.setPorts!(creds(), node.id, [mail, reversed]);
		const machine = instances.find((i) => i.name === 'edge-1')!;
		machine.ports = [
			{ fromPort: 9443, toPort: 9443, protocol: 'tcp', cidrs: ['203.0.113.7'] },
			{ fromPort: 9443, toPort: 9443, protocol: 'tcp', cidrs: ['198.51.100.0/24'] },
			...machine.ports.slice(0, 2)
		];
		await adapter.setPorts!(creds(), node.id, [mail, admin]);
		expect(puts()).toBe(before);

		// other addresses, then one port fewer, each in one step
		await adapter.setPorts!(creds(), node.id, [mail, { ...admin, allow: ['203.0.113.8'] }]);
		expect(open('edge-1')).toEqual([MESH, 'tcp/25 0.0.0.0/0', 'tcp/9443 203.0.113.8/32']);
		await adapter.setPorts!(creds(), node.id, [mail]);
		expect(open('edge-1')).toEqual([MESH, 'tcp/25 0.0.0.0/0']);
		await adapter.setPorts!(creds(), node.id, []);
		await adapter.setPorts!(creds(), node.id, []);
		expect(open('edge-1')).toEqual([MESH]);
		expect(puts()).toBe(before + 3);
		expect(open('edge-2')).toEqual([MESH, 'tcp/993 203.0.113.0/24']);

		await adapter.setPorts!(creds(), node.id, [mail]);
		await adapter.destroyNode(creds(), node.id);
		await adapter.setPorts!(creds(), node.id, []);
		await expect(adapter.setPorts!(creds(), node.id, [mail])).rejects.toThrow(
			/no Lightsail instance us-east-1\/edge-1/
		);
	});

	it('keeps public ports and edge ports apart, whichever comes first', async () => {
		const node = await adapter.createNode(creds(), spec());
		await adapter.setEdge!(creds(), node.id, true);
		await adapter.setPorts!(creds(), node.id, [mail]);
		expect(open('edge-1')).toEqual([MESH, ...EDGE, 'tcp/25 0.0.0.0/0']);
		await adapter.setEdge!(creds(), node.id, false);
		expect(open('edge-1')).toEqual([MESH, 'tcp/25 0.0.0.0/0']);
		await adapter.setEdge!(creds(), node.id, true);
		await adapter.setPorts!(creds(), node.id, []);
		expect(open('edge-1')).toEqual([MESH, ...EDGE]);

		// so neither can be a public port
		await expect(adapter.setPorts!(creds(), node.id, [{ ...mail, port: 443 }])).rejects.toThrow(
			/TCP 443 is for edge nodes/
		);
	});

	it('closes every other TCP port, and keeps UDP and ICMP rules someone added', async () => {
		const node = await adapter.createNode(creds(), spec());
		const machine = instances.find((i) => i.name === 'edge-1')!;
		const dns = { fromPort: 53, toPort: 53, protocol: 'udp', ipv6Cidrs: ['2001:db8::/32'] };
		// the console takes ranges with a dash
		const range = {
			fromPort: 123,
			toPort: 123,
			protocol: 'udp',
			cidrs: ['203.0.113.0-203.0.113.9']
		};
		const ping = { fromPort: 8, toPort: -1, protocol: 'icmp', cidrs: ['0.0.0.0/0'] };
		machine.ports.push(
			dns,
			ping,
			range,
			DEFAULT_PORTS[0]!,
			{ fromPort: 8000, toPort: 9000, protocol: 'tcp', cidrs: ['0.0.0.0/0'] },
			{ fromPort: 0, toPort: 65535, protocol: 'all', cidrs: ['0.0.0.0/0'] }
		);
		await adapter.setPorts!(creds(), node.id, []);
		expect(machine.ports).toEqual([MESH_RULE, dns, ping, range]);

		// the mesh port comes back if someone closed it
		machine.ports = [];
		await adapter.setPorts!(creds(), node.id, [mail]);
		expect(open('edge-1')).toEqual([MESH, 'tcp/25 0.0.0.0/0']);
	});

	it('refuses public ports it cannot open, and says why, changing nothing', async () => {
		await expect(adapter.setPorts!(creds(), 'us-east-1/theirs', [mail])).rejects.toThrow(
			/theirs wasn't created by Tramline/
		);
		await expect(adapter.setPorts!(creds(), 'us-east-1/theirs', [])).rejects.toThrow(/left alone/);
		expect(instances.find((i) => i.name === 'theirs')!.ports).toEqual(DEFAULT_PORTS);

		const node = await adapter.createNode(creds(), spec());
		await adapter.setPorts!(creds(), node.id, [mail]);
		const before = puts();
		// 60 addresses, and the mesh port's
		const allow = Array.from({ length: 30 }, (_, n) => `203.0.113.${n}`);
		const crowded = [25, 465].map((port) => ({ port, allow }));
		await expect(adapter.setPorts!(creds(), node.id, crowded)).rejects.toThrow(
			/Lightsail allows 60 addresses in an instance's firewall.* edge-1 needs 61/
		);
		for (const allow of [[], ['somewhere'], ['203.0.113.300'], ['203.0.113.0/33']]) {
			await expect(adapter.setPorts!(creds(), node.id, [{ port: 25, allow }])).rejects.toThrow(
				/nobody allowed|isn't an IPv4 address/
			);
		}
		expect(puts()).toBe(before);

		// a refused call and a failed operation are both errors, and the next try works
		failNext.set('PutInstancePublicPorts', 1);
		await expect(adapter.setPorts!(creds(), node.id, [])).rejects.toThrow(
			/PutInstancePublicPorts failed/
		);
		portsFail = true;
		await expect(adapter.setPorts!(creds(), node.id, [])).rejects.toThrow(
			/couldn’t change edge-1’s ports: try again/
		);
		expect(open('edge-1')).toEqual([MESH, 'tcp/25 0.0.0.0/0']);
		// the same port twice is one port, and anyone includes everyone
		await adapter.setPorts!(creds(), node.id, [mail, { port: 25, allow: ['203.0.113.7'] }, admin]);
		expect(open('edge-1')[1]).toBe('tcp/25 0.0.0.0/0');
		await adapter.setPorts!(creds(), node.id, []);
		expect(open('edge-1')).toEqual([MESH]);
	});

	it('destroys idempotently, even when the instance goes between looking and deleting', async () => {
		const node = await adapter.createNode(creds(), spec());
		const real = handle;
		let raced = false;
		const racing = lightsailAdapter({
			fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
				const target = new Headers(init.headers).get('x-amz-target');
				if (target?.endsWith('.DeleteInstance') && !raced) {
					raced = true;
					instances = instances.filter((i) => i.name !== 'edge-1');
				}
				return real(new URL(String(input)), init);
			}) as typeof fetch,
			now: () => NOW
		});
		await racing.destroyNode(creds(), node.id);
		expect(raced).toBe(true);
		await racing.destroyNode(creds(), node.id);
		expect(await adapter.getNode(creds(), node.id)).toBeNull();
	});

	it('lists nodes in the regions the account can use, and explains when it can use none', async () => {
		await adapter.createNode(creds(), spec());
		await adapter.createNode(creds(), spec({ name: 'london', region: 'eu-west-2' }));
		offRegions.add('ap-southeast-2');
		expect((await adapter.listNodes(creds())).map((n) => n.id)).toEqual([
			'eu-west-2/london',
			'us-east-1/edge-1'
		]);
		// GetInstances pages one at a time here
		expect(
			calls
				.filter((c) => c.action === 'GetInstances' && c.region === 'us-east-1')
				.map((c) => c.body.pageToken)
		).toEqual([undefined, '1']);
		denied.add('GetInstances');
		await expect(adapter.listNodes(creds())).rejects.toThrow(/Attach the policy/);
	});

	it('names instances safely', () => {
		expect(instanceName('Edge 1!')).toBe('edge-1');
		expect(instanceName('a')).toBe('tl-a');
		expect(instanceName('9lives')).toBe('tl-9lives');
		expect(instanceName('---')).toBe('tramline-node');
		expect(instanceName('x'.repeat(100))).toHaveLength(63);
	});

	it('rejects invalid AWS regions in endpoint()', () => {
		expect(endpoint('us-east-1')).toBe('https://lightsail.us-east-1.amazonaws.com/');
		expect(() => endpoint('evil.com#')).toThrow('Invalid AWS region');
		expect(() => endpoint('us-east-1.attacker.com')).toThrow('Invalid AWS region');
	});

	it('explains a response it can’t read, and a network failure', async () => {
		const junk = lightsailAdapter({
			fetch: (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch,
			now: () => NOW
		});
		await expect(junk.listRegions(creds())).rejects.toThrow(/isn’t JSON for GetRegions/);
		const down = lightsailAdapter({
			fetch: (async () => {
				throw new Error('ECONNRESET');
			}) as unknown as typeof fetch,
			now: () => NOW
		});
		await expect(down.listRegions(creds())).rejects.toThrow(
			/Couldn’t reach AWS Lightsail: ECONNRESET/
		);
	});

	it('explains the account and region refusals AWS gives', async () => {
		const answering = (status: number, body: string) =>
			lightsailAdapter({
				fetch: (async () => new Response(body, { status })) as unknown as typeof fetch,
				now: () => NOW
			});
		const error = (type: string, message = 'x') =>
			answering(400, JSON.stringify({ __type: type, message })).listRegions(creds());
		await expect(error('OptInRequired')).rejects.toThrow(/can’t use Lightsail in us-east-1 yet/);
		await expect(error('AccountSetupInProgressException')).rejects.toThrow(
			/still setting up this account/
		);
		await expect(error('RegionSetupInProgressException')).rejects.toThrow(
			/still setting up us-east-1 for this account/
		);
		await expect(
			answering(
				400,
				JSON.stringify({
					__type: 'com.amazonaws.lightsail#InvalidInputException',
					Message: 'Bad input'
				})
			).listRegions(creds())
		).rejects.toMatchObject({ code: 'InvalidInputException', message: 'Lightsail: Bad input' });
		await expect(answering(503, 'Service Unavailable').listRegions(creds())).rejects.toMatchObject({
			status: 503,
			code: null,
			message: 'Lightsail: HTTP 503'
		});
	});

	it('reports stopped instances, and treats terminated ones as gone', async () => {
		const tagged = (name: string, state: string): Instance => ({
			name,
			region: 'us-east-1',
			zone: 'us-east-1a',
			state,
			tags: [{ key: 'tramline', value: 'node' }],
			ports: [],
			request: {},
			metadata: null,
			pendingFor: 0
		});
		instances.push(
			tagged('stopping', 'stopping'),
			tagged('stopped', 'stopped'),
			tagged('odd', 'rebooting'),
			tagged('ending', 'shutting-down'),
			tagged('ended', 'terminated')
		);
		const nodes = await adapter.listNodes(creds());
		expect(nodes.map((n) => [n.name, n.status, n.address])).toEqual([
			['odd', 'unknown', null],
			['stopped', 'stopped', null],
			['stopping', 'stopped', null]
		]);
		expect(await adapter.getNode(creds(), 'us-east-1/ended')).toBeNull();
		await adapter.destroyNode(creds(), 'us-east-1/ending');
		expect(actions()).not.toContain('DeleteInstance');
	});

	it('uses the key pair another create imported a moment before', async () => {
		keyRace = true;
		await adapter.createNode(creds(), spec());
		expect(keyPairs.map((k) => k.publicKey)).toEqual(['ssh-rsa AAAA other']);
		expect(actions()).not.toContain('TagResource');
	});

	it('stops at a new instance that doesn’t run, a failed create, or a region with no Ubuntu', async () => {
		stopsInstead = true;
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/edge-1 is stopped, not running/
		);
		expect(ours()).toEqual([]);
		stopsInstead = false;

		failReason = 'The blueprint is not supported';
		failedZones.add('us-east-1a');
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/couldn’t create edge-1: The blueprint is not supported in us-east-1a/
		);
		expect(ours()).toEqual([]);

		noUbuntu = true;
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/no Ubuntu 24.04 blueprint in us-east-1/
		);
		noUbuntu = false;
		await expect(adapter.createNode(creds(), spec({ region: 'xx-nowhere-1' }))).rejects.toThrow(
			/no Lightsail region called xx-nowhere-1/
		);
	});

	it('rides out a brief server error while waiting, and passes on other failures', async () => {
		const real = handle;
		let polled = 0;
		const flaky = lightsailAdapter({
			fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
				const target = new Headers(init.headers).get('x-amz-target');
				// the first look once it exists fails, as AWS sometimes does
				if (target?.endsWith('.GetInstance') && ours().length && polled++ === 0) {
					return lightsailError('ServiceException', 'Internal error', 500);
				}
				return real(new URL(String(input)), init);
			}) as typeof fetch,
			now: () => NOW,
			pollMs: 1,
			readyTimeoutMs: 200
		});
		const node = await flaky.createNode(creds(), spec());
		expect(node.status).toBe('running');
		expect(polled).toBeGreaterThan(1);

		failNext.set('GetInstances', 1);
		await expect(adapter.listNodes(creds())).rejects.toThrow(/GetInstances failed/);
		failNext.set('DeleteInstance', 1);
		await expect(adapter.destroyNode(creds(), 'us-east-1/edge-1')).rejects.toThrow(
			/DeleteInstance failed/
		);
	});
});

// a real account: TRAMLINE_LIGHTSAIL_KEY_ID, TRAMLINE_LIGHTSAIL_SECRET and TRAMLINE_LIGHTSAIL_REGION
describe.skipIf(!process.env.TRAMLINE_LIGHTSAIL_SECRET)('Lightsail adapter against AWS', () => {
	it('passes the conformance suite', { timeout: 15 * 60_000 }, async () => {
		const steps = await conformance(lightsailAdapter(), {
			credentials: creds({
				accessKeyId: process.env.TRAMLINE_LIGHTSAIL_KEY_ID!,
				secretAccessKey: process.env.TRAMLINE_LIGHTSAIL_SECRET!
			}),
			region: process.env.TRAMLINE_LIGHTSAIL_REGION ?? 'us-east-1',
			offer: process.env.TRAMLINE_LIGHTSAIL_OFFER ?? 'nano_3_0',
			pollMs: 5_000
		});
		expect(steps).toContain('no orphans');
	});
});
