import { conformance, type NodeSpec } from '@tramline/adapter-sdk';
import { createHash, createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
	awsAdapter,
	CANONICAL,
	instanceName,
	METADATA_ADDRESS,
	type AwsCredentials
} from './index';
import {
	EGRESS_PER_GB,
	FAILURE_FOR_MS,
	parseProduct,
	PRICING_URL,
	SPOT_PRICES_FOR_MS
} from './pricing';
import { parseXml, text } from './xml';

/**
 * A fake EC2 that checks every request's SigV4 signature (computed here on
 * its own, not with the client's code) and keeps instances, security groups
 * and their rules. Instances go pending → running, and shutting-down →
 * terminated, one describe at a time; terminated ones stay listed, as in EC2.
 * A fake Price List API answers GetProducts, checking its signature too, and
 * DescribeSpotPriceHistory answers with two pages of current spot prices.
 */

const KEY = 'AKIAIOSFODNN7EXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const NOW = new Date('2026-11-03T12:00:00Z');
let clock: Date;

const creds = (overrides: Partial<AwsCredentials> = {}): AwsCredentials => ({
	accessKeyId: KEY,
	secretAccessKey: SECRET,
	diskGb: 20,
	openMeshPort: true,
	...overrides
});

interface Instance {
	id: string;
	region: string;
	state: string;
	tags: Record<string, string>;
	params: Record<string, string>;
	groups: string[];
}

let instances: Instance[];
let groups: { id: string; region: string; name: string; vpc: string; rules: string[] }[];
let actions: string[];
/** Instances rebooted, by ID. */
let reboots: string[];
let full: Set<string>;
let denied: Set<string>;
/** How many RunInstances answers get lost on the way back. */
let loseAnswers: number;
/** A type instances can be set to, but not started as. */
let noRoomFor: string | null;
let noDefaultVpc: boolean;
let seq: number;
let pricing: { body: Record<string, unknown>; target: string | null }[];
let pricingReply: (() => Response | Promise<Response>) | null;
let spotRequests: Record<string, string>[];
let spotReply: (() => Response | Promise<Response>) | null;
let spotQuota: boolean;

function reset() {
	instances = [
		{
			id: 'i-0000000000000aaaa',
			region: 'us-east-1',
			state: 'running',
			tags: { Name: 'theirs' },
			params: {},
			groups: ['sg-theirs']
		}
	];
	groups = [];
	actions = [];
	reboots = [];
	full = new Set();
	denied = new Set();
	loseAnswers = 0;
	noRoomFor = null;
	noDefaultVpc = false;
	seq = 0;
	clock = NOW;
	pricing = [];
	pricingReply = null;
	spotRequests = [];
	spotReply = null;
	spotQuota = false;
}

const xml = (action: string, body: string) =>
	new Response(
		`<?xml version="1.0" encoding="UTF-8"?>\n<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r-1</requestId>${body}</${action}Response>`,
		{ headers: { 'content-type': 'text/xml;charset=UTF-8' } }
	);
const awsError = (status: number, code: string, message: string) =>
	new Response(
		`<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>${code}</Code><Message>${message}</Message></Error></Errors><RequestID>r-2</RequestID></Response>`,
		{ status }
	);
const items = (list: string[]) => list.map((item) => `<item>${item}</item>`).join('');

/** SigV4 on its own, from the AWS documentation's steps. */
function expectedSignature(
	headers: Headers,
	body: string,
	host: string,
	region: string,
	service = 'ec2',
	signed = ['content-type', 'host', 'x-amz-date']
) {
	const sha = (v: string) => createHash('sha256').update(v).digest('hex');
	const mac = (k: string | Buffer, v: string) => createHmac('sha256', k).update(v).digest();
	const date = headers.get('x-amz-date')!;
	const lines = signed.map((name) => `${name}:${name === 'host' ? host : headers.get(name)}`);
	const canonical = `POST\n/\n\n${lines.join('\n')}\n\n${signed.join(';')}\n${sha(body)}`;
	const scope = `${date.slice(0, 8)}/${region}/${service}/aws4_request`;
	const key = mac(
		mac(mac(mac(`AWS4${SECRET}`, date.slice(0, 8)), region), service),
		'aws4_request'
	);
	return createHmac('sha256', key)
		.update(`AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha(canonical)}`)
		.digest('hex');
}

/** EC2's Filter.N.Name / Filter.N.Value.M, back into a map. */
function filtersOf(params: Record<string, string>) {
	const found: Record<string, string[]> = {};
	for (const [key, name] of Object.entries(params)) {
		const m = key.match(/^Filter\.(\d+)\.Name$/);
		if (!m) continue;
		found[name] = Object.entries(params)
			.filter(([k]) => k.startsWith(`Filter.${m[1]}.Value.`))
			.map(([, v]) => v);
	}
	return found;
}

const matches = (instance: Instance, filters: Record<string, string[]>) =>
	Object.entries(filters).every(([name, values]) => {
		if (name === 'instance-state-name') return values.includes(instance.state);
		if (name.startsWith('tag:')) return values.includes(instance.tags[name.slice(4)] ?? '');
		return true;
	});

const instanceXml = (i: Instance) =>
	`<instanceId>${i.id}</instanceId><instanceType>${i.params.InstanceType ?? 't3.micro'}</instanceType><instanceState><code>16</code><name>${i.state}</name></instanceState>` +
	(i.state === 'running' ? '<ipAddress>54.0.0.10</ipAddress>' : '') +
	`<vpcId>vpc-1</vpcId><groupSet>${items(i.groups.map((g) => `<groupId>${g}</groupId><groupName>${groups.find((x) => x.id === g)?.name ?? 'other'}</groupName>`))}</groupSet>` +
	`<tagSet>${items(Object.entries(i.tags).map(([k, v]) => `<key>${k}</key><value>${v}</value>`))}</tagSet>`;

const day = () => clock.toISOString().slice(0, 10).replace(/-/g, '');

/**
 * A product as GetProducts gives it: each PriceList entry is a JSON string
 * (trimmed from a real t3.micro answer, with its Reserved terms kept so
 * they're shown to be ignored).
 */
const product = (instanceType: string, usd: string) => {
	const sku = `SKU${instanceType.replace(/\W/g, '').toUpperCase()}`;
	return JSON.stringify({
		product: {
			productFamily: 'Compute Instance',
			attributes: {
				instanceType,
				regionCode: 'us-east-1',
				operatingSystem: 'Linux',
				tenancy: 'Shared',
				preInstalledSw: 'NA',
				capacitystatus: 'Used',
				licenseModel: 'No License required',
				usagetype: `BoxUsage:${instanceType}`,
				operation: 'RunInstances',
				servicecode: 'AmazonEC2'
			},
			sku
		},
		serviceCode: 'AmazonEC2',
		terms: {
			OnDemand: {
				[`${sku}.JRTCKXETXF`]: {
					priceDimensions: {
						[`${sku}.JRTCKXETXF.6YS6EN2CT7`]: {
							unit: 'Hrs',
							endRange: 'Inf',
							description: `$${usd} per On Demand Linux ${instanceType} Instance Hour`,
							appliesTo: [],
							rateCode: `${sku}.JRTCKXETXF.6YS6EN2CT7`,
							beginRange: '0',
							pricePerUnit: { USD: usd }
						}
					},
					sku,
					effectiveDate: '2026-10-01T00:00:00Z',
					offerTermCode: 'JRTCKXETXF',
					termAttributes: {}
				}
			},
			Reserved: {
				[`${sku}.4NA7Y494T4`]: {
					priceDimensions: {
						[`${sku}.4NA7Y494T4.6YS6EN2CT7`]: {
							unit: 'Hrs',
							pricePerUnit: { USD: '0.0001000000' }
						}
					},
					termAttributes: { LeaseContractLength: '1yr', PurchaseOption: 'No Upfront' }
				}
			}
		},
		version: '20261015000000',
		publicationDate: '2026-10-15T00:00:00Z'
	});
};

/** The Price List Query API: JSON 1.1, signed for pricing in us-east-1. */
async function handlePricing(url: URL, init: RequestInit): Promise<Response> {
	const body = String(init.body);
	const headers = new Headers(init.headers);
	const auth = headers.get('authorization')!;
	expect(auth).toContain(`Credential=${KEY}/${day()}/us-east-1/pricing/aws4_request,`);
	expect(auth).toContain('SignedHeaders=content-type;host;x-amz-date;x-amz-target,');
	expect(auth.split('Signature=')[1]).toBe(
		expectedSignature(headers, body, url.host, 'us-east-1', 'pricing', [
			'content-type',
			'host',
			'x-amz-date',
			'x-amz-target'
		])
	);
	expect(headers.get('content-type')).toBe('application/x-amz-json-1.1');
	const request = JSON.parse(body) as Record<string, unknown>;
	pricing.push({ body: request, target: headers.get('x-amz-target') });
	if (pricingReply) return pricingReply();
	const json = (value: unknown) =>
		new Response(JSON.stringify(value), {
			headers: { 'content-type': 'application/x-amz-json-1.1' }
		});
	if (!request.NextToken) {
		return json({
			FormatVersion: 'aws_v1',
			NextToken: 'page-2',
			PriceList: [
				product('t3.nano', '0.0052000000'),
				'{not json',
				// not one of the offered sizes
				product('t3.2xlarge', '0.3328000000'),
				product('m7i.large', '0.1008000000')
			]
		});
	}
	return json({ FormatVersion: 'aws_v1', PriceList: [product('t3.micro', '0.0104000000')] });
}

async function handle(url: URL, init: RequestInit): Promise<Response> {
	if (url.hostname === new URL(PRICING_URL).hostname) return handlePricing(url, init);
	const region = url.hostname.match(/^ec2\.([a-z0-9-]+)\.amazonaws\.com$/)![1]!;
	const body = String(init.body);
	const headers = new Headers(init.headers);
	const auth = headers.get('authorization')!;
	const credential = auth.match(/Credential=([^/]+)\/(\d{8})\/([^/]+)\/ec2\/aws4_request/)!;
	expect(credential[2]).toBe(day());
	expect(credential[3]).toBe(region);
	if (credential[1] !== KEY) {
		return awsError(
			401,
			'AuthFailure',
			'AWS was not able to validate the provided access credentials'
		);
	}
	if (auth.split('Signature=')[1] !== expectedSignature(headers, body, url.host, region)) {
		return awsError(
			403,
			'SignatureDoesNotMatch',
			'The request signature we calculated does not match'
		);
	}
	const params = Object.fromEntries(new URLSearchParams(body));
	expect(params.Version).toBe('2016-11-15');
	const action = params.Action!;
	actions.push(`${region} ${action}`);
	if (denied.has(action)) {
		return awsError(
			403,
			'UnauthorizedOperation',
			`You are not authorized to perform this operation. User: arn:aws:iam::123:user/tramline is not authorized to perform: ec2:${action}. Encoded authorization failure message: abc`
		);
	}
	const filters = filtersOf(params);

	switch (action) {
		case 'DescribeRegions':
			return xml(
				action,
				`<regionInfo>${items(['us-east-1', 'eu-west-2', 'xx-new-1'].map((r) => `<regionName>${r}</regionName><optInStatus>opt-in-not-required</optInStatus>`))}</regionInfo>`
			);
		case 'DescribeInstances': {
			let found: Instance[];
			if (params['InstanceId.1']) {
				const instance = instances.find(
					(i) => i.id === params['InstanceId.1'] && i.region === region
				);
				if (!instance) {
					return awsError(
						400,
						'InvalidInstanceID.NotFound',
						`The instance ID '${params['InstanceId.1']}' does not exist`
					);
				}
				found = [instance];
			} else {
				found = instances.filter((i) => i.region === region && matches(i, filters));
			}
			const reply = xml(
				action,
				`<reservationSet>${items(found.map((i) => `<reservationId>r-${i.id}</reservationId><instancesSet>${items([instanceXml(i)])}</instancesSet>`))}</reservationSet>`
			);
			for (const i of found) {
				if (i.state === 'pending') i.state = 'running';
				else if (i.state === 'shutting-down') i.state = 'terminated';
				else if (i.state === 'stopping') i.state = 'stopped';
			}
			return reply;
		}
		case 'DescribeImages':
			expect(params['Owner.1']).toBe(CANONICAL);
			expect(filters.name![0]).toContain('ubuntu-noble-24.04-amd64');
			return xml(
				action,
				`<imagesSet>${items([
					'<imageId>ami-old</imageId><creationDate>2026-06-01T00:00:00.000Z</creationDate><rootDeviceName>/dev/sda1</rootDeviceName>',
					'<imageId>ami-new</imageId><creationDate>2026-10-20T00:00:00.000Z</creationDate><rootDeviceName>/dev/sda1</rootDeviceName>'
				])}</imagesSet>`
			);
		case 'DescribeVpcs':
			return xml(
				action,
				`<vpcSet>${noDefaultVpc ? '' : items(['<vpcId>vpc-1</vpcId><isDefault>true</isDefault>'])}</vpcSet>`
			);
		case 'DescribeSubnets':
			return xml(
				action,
				`<subnetSet>${items([
					'<subnetId>subnet-b</subnetId><availabilityZone>us-east-1b</availabilityZone>',
					'<subnetId>subnet-a</subnetId><availabilityZone>us-east-1a</availabilityZone>'
				])}</subnetSet>`
			);
		case 'DescribeSecurityGroups': {
			const found = groups.filter(
				(g) =>
					g.region === region &&
					g.name === filters['group-name']![0] &&
					g.vpc === filters['vpc-id']![0]
			);
			return xml(
				action,
				`<securityGroupInfo>${items(found.map((g) => `<groupId>${g.id}</groupId>`))}</securityGroupInfo>`
			);
		}
		case 'CreateSecurityGroup': {
			const id = `sg-${++seq}`;
			groups.push({ id, region, name: params.GroupName!, vpc: params.VpcId!, rules: [] });
			return xml(action, `<return>true</return><groupId>${id}</groupId>`);
		}
		case 'AuthorizeSecurityGroupIngress': {
			const group = groups.find((g) => g.id === params.GroupId)!;
			const rule = `${params['IpPermissions.1.IpProtocol']}/${params['IpPermissions.1.FromPort']} ${params['IpPermissions.1.IpRanges.1.CidrIp']} ${params['IpPermissions.1.Ipv6Ranges.1.CidrIpv6']}`;
			if (group.rules.includes(rule)) {
				return awsError(400, 'InvalidPermission.Duplicate', 'the specified rule already exists');
			}
			group.rules.push(rule);
			return xml(action, '<return>true</return>');
		}
		case 'DescribeSpotPriceHistory': {
			spotRequests.push(params);
			if (spotReply) return spotReply();
			const price = (type: string, zone: string, usd: string, at: string, os = 'Linux/UNIX') =>
				`<instanceType>${type}</instanceType><productDescription>${os}</productDescription><spotPrice>${usd}</spotPrice><timestamp>${at}</timestamp><availabilityZone>${zone}</availabilityZone>`;
			const page =
				params.NextToken === 'spot-2'
					? [price('m7i.large', 'us-east-1b', '0.035000', '2026-11-03T11:00:00.000Z')]
					: [
							price('t3.nano', 'us-east-1a', '0.001600', '2026-11-03T09:00:00.000Z'),
							price('t3.nano', 'us-east-1b', '0.001900', '2026-11-03T10:00:00.000Z'),
							price('t3.micro', 'us-east-1a', '0.003100', '2026-11-03T11:30:00.000Z'),
							// an older change in the same zone, which the newer one replaced
							price('t3.micro', 'us-east-1a', '0.005000', '2026-11-02T08:00:00.000Z'),
							price('t3.micro', 'us-east-1b', '0.003500', '2026-11-03T07:00:00.000Z'),
							price('t3.micro', 'us-east-1c', '0.000100', '2026-11-03T07:00:00.000Z', 'Windows'),
							price('m7i.large', 'us-east-1a', '0.040000', '2026-11-03T06:00:00.000Z'),
							// not one of the offered sizes
							price('t3.2xlarge', 'us-east-1a', '0.010000', '2026-11-03T06:00:00.000Z')
						];
			return xml(
				action,
				`<spotPriceHistorySet>${items(page)}</spotPriceHistorySet>` +
					(params.NextToken ? '<nextToken/>' : '<nextToken>spot-2</nextToken>')
			);
		}
		case 'DescribeInstanceTypes': {
			const all = [
				['t3.micro', 2, 1024],
				['m7i.large', 2, 8192],
				['t3.nano', 2, 512],
				['m7i.8xlarge', 32, 131_072],
				['c7i.xlarge', 4, 8192],
				['m7i.metal-24xl', 96, 393_216]
			] as const;
			if (params['InstanceType.1']) {
				const one = all.filter(([name]) => name === params['InstanceType.1']);
				if (!one.length) {
					return awsError(
						400,
						'InvalidInstanceType',
						`Invalid instance type ${params['InstanceType.1']}`
					);
				}
				return xml(
					action,
					`<instanceTypeSet>${items(one.map(([name]) => `<instanceType>${name}</instanceType><processorInfo><supportedArchitectures>${items(['x86_64'])}</supportedArchitectures></processorInfo>`))}</instanceTypeSet>`
				);
			}
			const page = params.NextToken === 'page-2' ? all.slice(3) : all.slice(0, 3);
			return xml(
				action,
				`<instanceTypeSet>${items(page.map(([name, vcpus, mem]) => `<instanceType>${name}</instanceType><vCpuInfo><defaultVCpus>${vcpus}</defaultVCpus></vCpuInfo><memoryInfo><sizeInMiB>${mem}</sizeInMiB></memoryInfo>`))}</instanceTypeSet>` +
					(params.NextToken ? '' : '<nextToken>page-2</nextToken>')
			);
		}
		case 'RunInstances': {
			// AWS answers a token it has seen with the instance it made then
			const same = instances.find((i) => i.params.ClientToken === params.ClientToken);
			if (same) {
				if (loseAnswers-- > 0) throw new TypeError('socket hang up');
				return xml(action, `<instancesSet>${items([instanceXml(same)])}</instancesSet>`);
			}
			const subnet = params['NetworkInterface.1.SubnetId']!;
			if (full.has(subnet)) {
				return awsError(
					500,
					'InsufficientInstanceCapacity',
					`We currently do not have sufficient ${params.InstanceType} capacity in the Availability Zone you requested`
				);
			}
			if (spotQuota && params['InstanceMarketOptions.MarketType'] === 'spot') {
				return awsError(400, 'MaxSpotInstanceCountExceeded', 'Max spot instance count exceeded');
			}
			const tags: Record<string, string> = {};
			for (let n = 1; params[`TagSpecification.1.Tag.${n}.Key`]; n++) {
				tags[params[`TagSpecification.1.Tag.${n}.Key`]!] =
					params[`TagSpecification.1.Tag.${n}.Value`]!;
			}
			const instance: Instance = {
				id: `i-${String(++seq).padStart(17, '0')}`,
				region,
				state: 'pending',
				tags,
				params,
				groups: [params['NetworkInterface.1.SecurityGroupId.1'] ?? 'sg-default']
			};
			instances.push(instance);
			if (loseAnswers-- > 0) throw new TypeError('socket hang up');
			return xml(action, `<instancesSet>${items([instanceXml(instance)])}</instancesSet>`);
		}
		case 'ModifyInstanceAttribute': {
			const instance = instances.find((i) => i.id === params.InstanceId)!;
			if (params['InstanceType.Value']) {
				if (instance.state !== 'stopped') {
					return awsError(
						400,
						'IncorrectInstanceState',
						'The instance is not in the stopped state'
					);
				}
				instance.params.InstanceType = params['InstanceType.Value'];
				return xml(action, '<return>true</return>');
			}
			instance.groups = Object.entries(params)
				.filter(([k]) => /^GroupId\.\d+$/.test(k))
				.sort(([a], [b]) => Number(a.slice(8)) - Number(b.slice(8)))
				.map(([, v]) => v);
			return xml(action, '<return>true</return>');
		}
		case 'StopInstances': {
			const instance = instances.find((i) => i.id === params['InstanceId.1'])!;
			// the next look finds it stopped
			instance.state = 'stopping';
			return xml(action, '<return>true</return>');
		}
		case 'RebootInstances':
		case 'StartInstances': {
			const instance = instances.find((i) => i.id === params['InstanceId.1'])!;
			if (action === 'StartInstances' && instance.params.InstanceType === noRoomFor) {
				return awsError(500, 'InsufficientInstanceCapacity', `No room for ${noRoomFor}`);
			}
			if (action === 'RebootInstances') reboots.push(instance.id);
			else instance.state = 'running';
			return xml(action, '<return>true</return>');
		}
		case 'TerminateInstances': {
			const instance = instances.find((i) => i.id === params['InstanceId.1'])!;
			instance.state = 'shutting-down';
			return xml(action, '<instancesSet></instancesSet>');
		}
	}
	return awsError(400, 'InvalidAction', `unexpected ${action}`);
}

const fetcher = (async (input: string | URL, init: RequestInit = {}) =>
	handle(new URL(String(input)), init)) as typeof fetch;

const adapter = awsAdapter({ fetch: fetcher, now: () => clock, stopPollMs: 1 });
/** An adapter with a price cache of its own. */
const fresh = () => awsAdapter({ fetch: fetcher, now: () => clock });
const later = (ms: number) => (clock = new Date(clock.getTime() + ms));
const MINUTE = 60_000;
const hourly = async (a = fresh(), c = creds()) =>
	Object.fromEntries((await a.listOffers(c, 'us-east-1')).map((o) => [o.id, o.hourly]));
const PRICED = { 't3.nano': 0.0052, 't3.micro': 0.0104, 'm7i.large': 0.1008, 'c7i.xlarge': null };
const UNPRICED = { 't3.nano': null, 't3.micro': null, 'm7i.large': null, 'c7i.xlarge': null };
const SPOT = { 't3.nano': 0.0016, 't3.micro': 0.0031, 'm7i.large': 0.035, 'c7i.xlarge': null };
const spotHourly = async (a = fresh(), c = creds()) =>
	Object.fromEntries((await a.listOffers(c, 'us-east-1')).map((o) => [o.id, o.spotHourly]));

const spec = (overrides: Partial<NodeSpec> = {}): NodeSpec => ({
	name: 'aws-node',
	region: 'us-east-1',
	offer: 't3.micro',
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

describe('AWS adapter', () => {
	it('passes the conformance suite', async () => {
		const steps = await conformance(adapter, {
			credentials: creds(),
			invalidCredentials: creds({ secretAccessKey: 'x'.repeat(40) }),
			region: 'us-east-1',
			offer: 't3.micro',
			pollMs: 1
		});
		expect(steps).toContain('no orphans');
		expect(instances.filter((i) => i.state !== 'terminated').map((i) => i.tags.Name)).toEqual([
			'theirs'
		]);
	});

	it('checks the key’s shape before calling AWS', () => {
		const schema = adapter.credentials;
		expect(schema.safeParse(creds({ accessKeyId: 'my-key' })).success).toBe(false);
		expect(schema.safeParse(creds({ secretAccessKey: 'short' })).success).toBe(false);
		expect(schema.parse({ accessKeyId: ` ${KEY} `, secretAccessKey: SECRET })).toEqual({
			accessKeyId: KEY,
			secretAccessKey: SECRET,
			diskGb: 40,
			openMeshPort: true
		});
	});

	it('explains an unknown key, a wrong secret and a missing permission', async () => {
		await expect(adapter.validate(creds({ accessKeyId: 'AKIAEXAMPLE000000000' }))).rejects.toThrow(
			/doesn’t recognise that access key/
		);
		await expect(adapter.validate(creds({ secretAccessKey: 'y'.repeat(40) }))).rejects.toThrow(
			/refused the secret access key/
		);
		denied.add('DescribeInstances');
		await expect(adapter.validate(creds())).rejects.toThrow(
			/not authorized to perform: ec2:DescribeInstances\. Attach the policy in docs\/adapters\/aws\.md/
		);
	});

	it('lists enabled regions with where they are', async () => {
		expect(await adapter.listRegions(creds())).toEqual([
			{ id: 'eu-west-2', name: 'eu-west-2 (London)' },
			{ id: 'us-east-1', name: 'us-east-1 (N. Virginia)' },
			{ id: 'xx-new-1', name: 'xx-new-1' }
		]);
	});

	it('offers current x86 sizes up to 16 vCPUs over every page, smallest first', async () => {
		const offers = await adapter.listOffers(creds(), 'us-east-1');
		expect(offers.map((o) => o.id)).toEqual(['t3.nano', 't3.micro', 'm7i.large', 'c7i.xlarge']);
		expect(offers[1]).toMatchObject({ vcpus: 2, memoryMb: 1024, diskGb: 20, arch: 'amd64' });
		await expect(adapter.listOffers(creds(), 'moon-1')).rejects.toThrow(/no region called moon-1/);
	});

	it('prices offers from the Price List API, in one query for every size', async () => {
		const offers = await fresh().listOffers(creds(), 'us-east-1');
		expect(Object.fromEntries(offers.map((o) => [o.id, o.hourly]))).toEqual(PRICED);
		expect(offers.every((o) => o.egressPerGb === EGRESS_PER_GB)).toBe(true);
		expect(EGRESS_PER_GB).toBe(0.09);

		// both pages of the same query
		expect(pricing).toHaveLength(2);
		const [first, second] = pricing;
		expect(first!.target).toBe('AWSPriceListService.GetProducts');
		expect(first!.body).toMatchObject({
			ServiceCode: 'AmazonEC2',
			FormatVersion: 'aws_v1',
			MaxResults: 100
		});
		expect(first!.body.NextToken).toBeUndefined();
		expect(second!.body).toEqual({ ...first!.body, NextToken: 'page-2' });
		const byField = Object.fromEntries(
			(first!.body.Filters as { Type: string; Field: string; Value: string }[]).map((f) => [
				f.Field,
				`${f.Type} ${f.Value}`
			])
		);
		expect(byField).toEqual({
			regionCode: 'TERM_MATCH us-east-1',
			operatingSystem: 'TERM_MATCH Linux',
			tenancy: 'TERM_MATCH Shared',
			preInstalledSw: 'TERM_MATCH NA',
			capacitystatus: 'TERM_MATCH Used',
			licenseModel: 'TERM_MATCH No License required',
			instanceType: 'ANY_OF t3.nano,t3.micro,m7i.large,c7i.xlarge'
		});
	});

	it('prices spot from the current Linux spot prices, the lowest across zones', async () => {
		expect(adapter.capabilities.spot).toBe(true);
		expect(await spotHourly()).toEqual(SPOT);
		// both pages of one query in the region, for the offered sizes as of now
		expect(spotRequests).toHaveLength(2);
		const [first, second] = spotRequests;
		expect(first).toMatchObject({
			'ProductDescription.1': 'Linux/UNIX',
			StartTime: NOW.toISOString(),
			MaxResults: '1000',
			'InstanceType.1': 't3.nano',
			'InstanceType.2': 't3.micro',
			'InstanceType.3': 'm7i.large',
			'InstanceType.4': 'c7i.xlarge'
		});
		expect(first!.NextToken).toBeUndefined();
		expect(second).toEqual({ ...first, NextToken: 'spot-2' });
		expect(actions.filter((a) => a.endsWith('DescribeSpotPriceHistory'))).toEqual([
			'us-east-1 DescribeSpotPriceHistory',
			'us-east-1 DescribeSpotPriceHistory'
		]);
	});

	it('keeps spot prices for an hour', async () => {
		const priced = fresh();
		expect(await spotHourly(priced)).toEqual(SPOT);
		later(SPOT_PRICES_FOR_MS - MINUTE);
		expect(await spotHourly(priced)).toEqual(SPOT);
		expect(spotRequests).toHaveLength(2);
		later(2 * MINUTE);
		expect(await spotHourly(priced)).toEqual(SPOT);
		expect(spotRequests).toHaveLength(4);
		// on-demand prices are still a day old at most, so they weren't asked for again
		expect(pricing).toHaveLength(2);
	});

	it('leaves spot prices unknown without ec2:DescribeSpotPriceHistory, and asks again after 10 minutes', async () => {
		const priced = fresh();
		denied.add('DescribeSpotPriceHistory');
		const offers = await priced.listOffers(creds(), 'us-east-1');
		expect(offers.map((o) => o.spotHourly)).toEqual([null, null, null, null]);
		expect(Object.fromEntries(offers.map((o) => [o.id, o.hourly]))).toEqual(PRICED);
		denied.clear();
		later(FAILURE_FOR_MS - MINUTE);
		expect(await spotHourly(priced)).toEqual(UNPRICED);
		expect(spotRequests).toHaveLength(0);
		later(2 * MINUTE);
		expect(await spotHourly(priced)).toEqual(SPOT);
	});

	it('leaves spot prices unknown on a timeout or junk, and keeps the last ones when a refresh fails', async () => {
		for (const reply of [
			() => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
			() => new Response('<html>busy</html>', { status: 503 }),
			() => new Response('not xml')
		]) {
			spotReply = reply;
			expect(await spotHourly()).toEqual(UNPRICED);
		}
		spotReply = null;
		const priced = fresh();
		expect(await spotHourly(priced)).toEqual(SPOT);
		later(SPOT_PRICES_FOR_MS + MINUTE);
		spotReply = () => awsError(503, 'RequestLimitExceeded', 'Request limit exceeded.');
		expect(await spotHourly(priced)).toEqual(SPOT);
	});

	it('reads only hourly, non-zero on-demand USD prices from a product', () => {
		const micro = product('t3.micro', '0.0104000000');
		expect(parseProduct(micro)).toEqual({ type: 't3.micro', hourly: 0.0104 });
		expect(parseProduct(JSON.parse(micro))).toEqual({ type: 't3.micro', hourly: 0.0104 });
		expect(parseProduct(product('t3.micro', '0.0000000000'))).toBeNull();
		expect(parseProduct(product('t3.micro', 'n/a'))).toBeNull();
		expect(parseProduct(micro.replace('"unit":"Hrs"', '"unit":"GB"'))).toBeNull();
		expect(parseProduct('{"product":{}}')).toBeNull();
		expect(parseProduct('[')).toBeNull();
		expect(parseProduct(42)).toBeNull();
	});

	it('leaves prices unknown when the policy lacks pricing:GetProducts, and asks again after 10 minutes', async () => {
		const priced = fresh();
		pricingReply = () =>
			new Response(
				JSON.stringify({
					__type: 'AccessDeniedException',
					Message:
						'User: arn:aws:iam::123:user/tramline is not authorized to perform: pricing:GetProducts'
				}),
				{ status: 400 }
			);
		const offers = await priced.listOffers(creds(), 'us-east-1');
		expect(offers.map((o) => o.id)).toEqual(['t3.nano', 't3.micro', 'm7i.large', 'c7i.xlarge']);
		expect(offers.map((o) => o.hourly)).toEqual([null, null, null, null]);
		expect(offers[0]!.egressPerGb).toBe(EGRESS_PER_GB);
		await expect(priced.validate(creds())).resolves.toBeUndefined();

		// the failure is remembered for 10 minutes
		pricingReply = null;
		later(9 * MINUTE);
		expect(await hourly(priced)).toEqual(UNPRICED);
		expect(pricing).toHaveLength(1);
		later(2 * MINUTE);
		expect(await hourly(priced)).toEqual(PRICED);
		expect(pricing).toHaveLength(3);
	});

	it('leaves prices unknown on a timeout, junk, or a page it can’t read', async () => {
		for (const reply of [
			() => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
			() => new Response('<html>busy</html>', { status: 503 }),
			() => new Response('not json'),
			() => new Response(JSON.stringify({ PriceList: 'nope' })),
			() => new Response(JSON.stringify({ message: 'Rate exceeded' }), { status: 429 })
		]) {
			pricingReply = reply;
			expect(await hourly()).toEqual(UNPRICED);
		}
		expect(pricing).toHaveLength(5);
	});

	it('keeps prices for a day, per region', async () => {
		const priced = fresh();
		expect(await hourly(priced)).toEqual(PRICED);
		expect(pricing).toHaveLength(2);
		later(23 * 60 * MINUTE);
		expect(await hourly(priced, creds({ diskGb: 40 }))).toEqual(PRICED);
		expect(pricing).toHaveLength(2);
		// another region is a query of its own
		await priced.listOffers(creds(), 'eu-west-2');
		expect(pricing).toHaveLength(4);
		expect(pricing[2]!.body.Filters).toContainEqual({
			Type: 'TERM_MATCH',
			Field: 'regionCode',
			Value: 'eu-west-2'
		});
		later(2 * 60 * MINUTE);
		expect(await hourly(priced)).toEqual(PRICED);
		expect(pricing).toHaveLength(6);
	});

	it('keeps the last prices when a refresh fails', async () => {
		const priced = fresh();
		expect(await hourly(priced)).toEqual(PRICED);
		later(25 * 60 * MINUTE);
		pricingReply = () => new Response('{"__type":"ThrottlingException"}', { status: 400 });
		expect(await hourly(priced)).toEqual(PRICED);
		expect(await hourly(priced)).toEqual(PRICED);
		// the failure is remembered, so the second call didn't ask
		expect(pricing).toHaveLength(3);
	});

	it('runs a tagged instance with no role, IMDSv2 one hop only, an encrypted disk and the mesh port', async () => {
		const node = await adapter.createNode(creds(), spec());
		expect(node).toMatchObject({ name: 'aws-node', region: 'us-east-1', status: 'provisioning' });
		expect(node.id).toMatch(/^us-east-1\/i-0+\d+$/);

		const { params, tags } = instances.at(-1)!;
		expect(tags).toEqual({ tramline: 'node', Name: 'aws-node' });
		expect(params).toMatchObject({
			ImageId: 'ami-new',
			InstanceType: 't3.micro',
			'NetworkInterface.1.SubnetId': 'subnet-a',
			'NetworkInterface.1.AssociatePublicIpAddress': 'true',
			'NetworkInterface.1.SecurityGroupId.1': 'sg-1',
			'BlockDeviceMapping.1.DeviceName': '/dev/sda1',
			'BlockDeviceMapping.1.Ebs.VolumeSize': '20',
			'BlockDeviceMapping.1.Ebs.Encrypted': 'true',
			'BlockDeviceMapping.1.Ebs.DeleteOnTermination': 'true',
			'MetadataOptions.HttpTokens': 'required',
			'MetadataOptions.HttpPutResponseHopLimit': '1',
			'TagSpecification.2.ResourceType': 'volume'
		});
		expect(Object.keys(params).some((k) => k.startsWith('IamInstanceProfile'))).toBe(false);
		expect(Object.keys(params).some((k) => k.startsWith('KeyName'))).toBe(false);
		const userData = Buffer.from(params.UserData!, 'base64').toString();
		expect(userData).toContain("--token 'tljoin_abc'");
		expect(userData).toContain(`ADDRESS=$(${METADATA_ADDRESS} || true)`);

		expect(groups).toEqual([
			expect.objectContaining({
				name: 'tramline-mesh',
				vpc: 'vpc-1',
				rules: ['udp/51820 0.0.0.0/0 ::/0']
			})
		]);
		// a second node reuses the group and its rule
		await adapter.createNode(creds(), spec({ name: 'second' }));
		expect(groups).toHaveLength(1);

		expect(await adapter.getNode(creds(), node.id)).toMatchObject({
			status: 'provisioning',
			address: null
		});
		expect(await adapter.getNode(creds(), node.id)).toMatchObject({
			status: 'running',
			address: '54.0.0.10'
		});
	});

	it('tries the next zone when one is full, and says when all are', async () => {
		full.add('subnet-a');
		await adapter.createNode(creds(), spec());
		expect(instances.at(-1)!.params['NetworkInterface.1.SubnetId']).toBe('subnet-b');
		full.add('subnet-b');
		await expect(adapter.createNode(creds(), spec({ name: 'next' }))).rejects.toThrow(
			/No availability zone in us-east-1 can run a t3\.micro.*Try another size or region/
		);
	});

	it('runs a one-time spot instance, terminated when AWS takes it back, in the cheapest zone first', async () => {
		const priced = fresh();
		// nothing priced yet: zones in order
		await priced.createNode(creds(), spec({ name: 'early', spot: true }));
		expect(instances.at(-1)!.params['NetworkInterface.1.SubnetId']).toBe('subnet-a');

		await priced.listOffers(creds(), 'us-east-1');
		const node = await priced.createNode(creds(), spec({ spot: true, offer: 'm7i.large' }));
		const { params, tags } = instances.at(-1)!;
		expect(params).toMatchObject({
			InstanceType: 'm7i.large',
			'InstanceMarketOptions.MarketType': 'spot',
			'InstanceMarketOptions.SpotOptions.SpotInstanceType': 'one-time',
			'InstanceMarketOptions.SpotOptions.InstanceInterruptionBehavior': 'terminate',
			// m7i.large is cheaper in us-east-1b
			'NetworkInterface.1.SubnetId': 'subnet-b',
			'MetadataOptions.HttpTokens': 'required'
		});
		// no max price: it pays the spot price, up to on-demand
		expect(Object.keys(params).some((k) => k.includes('MaxPrice'))).toBe(false);
		expect(tags).toEqual({ tramline: 'node', Name: 'aws-node' });

		// still the next zone when that one is full
		full.add('subnet-b');
		await priced.createNode(creds(), spec({ name: 'full', spot: true, offer: 'm7i.large' }));
		expect(instances.at(-1)!.params['NetworkInterface.1.SubnetId']).toBe('subnet-a');
		full.add('subnet-a');
		await expect(
			priced.createNode(creds(), spec({ name: 'none', spot: true, offer: 'm7i.large' }))
		).rejects.toThrow(/can run a spot m7i\.large/);
		full.clear();

		// AWS takes it back: shutting down, then terminated, and gone either way
		expect(await priced.getNode(creds(), node.id)).toMatchObject({ status: 'provisioning' });
		instances.find((i) => node.id.endsWith(i.id))!.state = 'shutting-down';
		expect(await priced.getNode(creds(), node.id)).toBeNull();
		expect(await priced.getNode(creds(), node.id)).toBeNull();
		expect((await priced.listNodes(creds())).map((n) => n.id)).not.toContain(node.id);
		await expect(priced.destroyNode(creds(), node.id)).resolves.toBeUndefined();
		// its name is free for the replacement
		await priced.createNode(creds(), spec({ spot: true }));
	});

	it('runs an on-demand instance without market options', async () => {
		await adapter.createNode(creds(), spec());
		await adapter.createNode(creds(), spec({ name: 'off', spot: false }));
		for (const { params } of instances.slice(-2)) {
			expect(Object.keys(params).some((k) => k.startsWith('InstanceMarketOptions'))).toBe(false);
		}
	});

	it('explains the spot quota, which is separate from the on-demand one', async () => {
		spotQuota = true;
		await expect(adapter.createNode(creds(), spec({ spot: true }))).rejects.toThrow(
			/spot vCPU quota in us-east-1.*separate from the on-demand one/
		);
		await adapter.createNode(creds(), spec());
	});

	it('won’t reuse a name, needs a default VPC, and can leave the mesh port alone', async () => {
		await adapter.createNode(creds(), spec());
		await expect(adapter.createNode(creds(), spec())).rejects.toThrow(
			/already has a Tramline instance called aws-node/
		);
		await adapter.createNode(creds({ openMeshPort: false }), spec({ name: 'closed' }));
		expect(instances.at(-1)!.params['NetworkInterface.1.SecurityGroupId.1']).toBeUndefined();
		expect(groups).toHaveLength(1);
		noDefaultVpc = true;
		await expect(adapter.createNode(creds(), spec({ name: 'novpc' }))).rejects.toThrow(
			/Create default VPC/
		);
	});

	it('only lists and terminates instances it created', async () => {
		const node = await adapter.createNode(creds(), spec());
		expect((await adapter.listNodes(creds())).map((n) => n.id)).toEqual([node.id]);
		expect(await adapter.getNode(creds(), 'us-east-1/i-0000000000000aaaa')).toBeNull();
		await expect(adapter.destroyNode(creds(), 'us-east-1/i-0000000000000aaaa')).rejects.toThrow(
			/left alone/
		);
		expect(instances[0]!.state).toBe('running');
		await expect(adapter.getNode(creds(), 'not-an-id')).rejects.toThrow(/isn't an EC2 instance ID/);
		expect(await adapter.getNode(creds(), 'us-east-1/i-0123456789abcdef0')).toBeNull();
	});

	it('opens TCP 80 and 443 to an edge instance through its own security group, and closes them', async () => {
		const node = await adapter.createNode(creds(), spec());
		const instance = instances.at(-1)!;
		await adapter.setEdge!(creds(), node.id, true);
		expect(groups.find((g) => g.name === 'tramline-edge')).toMatchObject({
			vpc: 'vpc-1',
			rules: ['tcp/80 0.0.0.0/0 ::/0', 'tcp/443 0.0.0.0/0 ::/0']
		});
		const edge = groups.find((g) => g.name === 'tramline-edge')!.id;
		// the mesh group stays, and the mesh group's rules are untouched
		expect(instance.groups).toEqual(['sg-1', edge]);
		expect(groups.find((g) => g.name === 'tramline-mesh')!.rules).toEqual([
			'udp/51820 0.0.0.0/0 ::/0'
		]);

		// opening again changes nothing; a second node reuses the group
		await adapter.setEdge!(creds(), node.id, true);
		expect(actions.filter((a) => a.endsWith('ModifyInstanceAttribute'))).toHaveLength(1);
		const second = await adapter.createNode(creds(), spec({ name: 'second' }));
		await adapter.setEdge!(creds(), second.id, true);
		expect(groups.filter((g) => g.name === 'tramline-edge')).toHaveLength(1);

		await adapter.setEdge!(creds(), node.id, false);
		expect(instance.groups).toEqual(['sg-1']);
		await adapter.setEdge!(creds(), node.id, false);
		expect(actions.filter((a) => a.endsWith('ModifyInstanceAttribute'))).toHaveLength(3);

		// a machine that's gone has nothing to close, and can't be opened
		await adapter.setEdge!(creds(), 'us-east-1/i-0123456789abcdef0', false);
		await expect(adapter.setEdge!(creds(), 'us-east-1/i-0123456789abcdef0', true)).rejects.toThrow(
			/There is no instance/
		);
	});

	it('only changes the groups of instances it created, and closes nothing that was never opened', async () => {
		await expect(adapter.setEdge!(creds(), 'us-east-1/i-0000000000000aaaa', true)).rejects.toThrow(
			/left alone/
		);
		expect(instances[0]!.groups).toEqual(['sg-theirs']);
		const node = await adapter.createNode(creds(), spec());
		await adapter.setEdge!(creds(), node.id, false);
		expect(groups.some((g) => g.name === 'tramline-edge')).toBe(false);
		denied.add('ModifyInstanceAttribute');
		await expect(adapter.setEdge!(creds(), node.id, true)).rejects.toThrow(
			/ec2:ModifyInstanceAttribute/
		);
	});

	it('reboots instances it created, and starts one that has stopped', async () => {
		const node = await adapter.createNode(creds(), spec());
		const instance = instances.at(-1)!;
		instance.state = 'running';
		await adapter.restart!(creds(), node.id);
		expect(reboots).toEqual([instance.id]);

		instance.state = 'stopped';
		await adapter.restart!(creds(), node.id);
		expect(instance.state).toBe('running');
		expect(reboots).toHaveLength(1);

		await expect(adapter.restart!(creds(), 'us-east-1/i-0000000000000aaaa')).rejects.toThrow(
			/left alone/
		);
		await expect(adapter.restart!(creds(), 'us-east-1/i-0123456789abcdef0')).rejects.toThrow(
			/There is no instance/
		);
		denied.add('RebootInstances');
		instance.state = 'running';
		await expect(adapter.restart!(creds(), node.id)).rejects.toThrow(/ec2:RebootInstances/);
	});

	it('launches one instance when an answer is lost, and says so when it cannot tell', async () => {
		const before = instances.length;
		loseAnswers = 1;
		const node = await adapter.createNode(creds(), spec());
		expect(instances).toHaveLength(before + 1);
		expect(node.id).toBe(`us-east-1/${instances.at(-1)!.id}`);
		loseAnswers = 2;
		await expect(adapter.createNode(creds(), spec({ name: 'other' }))).rejects.toThrow(
			/other may have been created all the same.*Find leftovers/
		);
		expect(instances).toHaveLength(before + 2);
	});

	it('starts an instance again when its type cannot change, or has no room', async () => {
		const node = await adapter.createNode(creds(), spec());
		const instance = instances.at(-1)!;
		instance.state = 'running';
		const type = instance.params.InstanceType;
		denied.add('ModifyInstanceAttribute');
		await expect(adapter.resize!(creds(), node.id, 'm7i.large')).rejects.toThrow(
			/is running at its old size/
		);
		expect(instance.state).toBe('running');

		denied.clear();
		noRoomFor = 'm7i.large';
		await expect(adapter.resize!(creds(), node.id, 'm7i.large')).rejects.toThrow(
			/No room for m7i.large.*is running at its old size/
		);
		expect(instance).toMatchObject({ state: 'running', params: { InstanceType: type } });

		// one left off with its new type is started when asked again
		instance.state = 'stopped';
		await adapter.resize!(creds(), node.id, type!);
		expect(instance.state).toBe('running');
	});

	it('changes the type of an instance it created: stopped, changed, started', async () => {
		const node = await adapter.createNode(creds(), spec());
		const instance = instances.at(-1)!;
		instance.state = 'running';
		await adapter.resize!(creds(), node.id, 'm7i.large');
		expect(instance.params.InstanceType).toBe('m7i.large');
		expect(instance.state).toBe('running');
		const order = actions.filter((a) =>
			/StopInstances|ModifyInstanceAttribute|StartInstances/.test(a)
		);
		expect(order.map((a) => a.split(' ').at(-1))).toEqual([
			'StopInstances',
			'ModifyInstanceAttribute',
			'StartInstances'
		]);

		// nothing is stopped for a size that isn't there, or for someone else's instance
		actions = [];
		await expect(adapter.resize!(creds(), node.id, 'm7i.huge')).rejects.toThrow(/no size m7i.huge/);
		await expect(
			adapter.resize!(creds(), 'us-east-1/i-0000000000000aaaa', 'm7i.large')
		).rejects.toThrow(/left alone/);
		expect(actions.some((a) => a.endsWith('StopInstances'))).toBe(false);
		denied.add('StopInstances');
		await expect(adapter.resize!(creds(), node.id, 'c7i.xlarge')).rejects.toThrow(
			/ec2:StopInstances/
		);
	});

	it('keeps Name tags printable and short', () => {
		expect(instanceName('aws-node')).toBe('aws-node');
		expect(instanceName('a<b>c')).toBe('a-b-c');
		expect(instanceName('x'.repeat(80))).toHaveLength(63);
		expect(instanceName('')).toBe('tramline-node');
	});
});

describe('XML', () => {
	it('reads elements, text, entities, CDATA and comments', () => {
		const doc = parseXml(
			'<?xml version="1.0"?><!-- c --><a xmlns="x"><b>1 &lt; 2 &amp;&#65;&#x42;</b><c><![CDATA[<raw>]]></c><d/></a>'
		);
		const a = doc.children[0];
		expect(text(a, 'b')).toBe('1 < 2 &AB');
		expect(text(a, 'c')).toBe('<raw>');
		expect(text(a, 'd')).toBe('');
		expect(text(a, 'missing')).toBeNull();
	});

	it('rejects malformed XML, and never expands a DTD', () => {
		expect(() => parseXml('<a><b></a>')).toThrow(/Unexpected <\/a>/);
		expect(() => parseXml('<a>')).toThrow(/Unclosed <a>/);
		expect(() => parseXml('<a><!-- open')).toThrow(/Unterminated/);
		const doc = parseXml('<!DOCTYPE a [<!ENTITY x "boom">]><a>&x;</a>');
		expect(doc.children.find((c) => c.name === 'a')!.text).toBe('&x;');
	});

	it('runs in linear time on hostile input and leaves out-of-range numeric entities intact', () => {
		const started = performance.now();
		expect(() => parseXml('<a>' + '<'.repeat(100_000))).toThrow();
		parseXml(`<a>${'&amp;'.repeat(100_000)}</a>`);
		expect(performance.now() - started).toBeLessThan(500);
		expect(parseXml('<a>&#9999999;&#x110000;</a>').children[0]!.text).toBe('&#9999999;&#x110000;');
	});

	it('rejects invalid AWS regions in endpoint()', async () => {
		const { endpoint } = await import('./client');
		expect(() => endpoint('evil.com#')).toThrow('Invalid AWS region');
		expect(() => endpoint('us-east-1.attacker.com')).toThrow('Invalid AWS region');
	});
});

// a real account: TRAMLINE_AWS_KEY_ID, TRAMLINE_AWS_SECRET and TRAMLINE_AWS_REGION
describe.skipIf(!process.env.TRAMLINE_AWS_SECRET)('AWS adapter against AWS', () => {
	it('passes the conformance suite', { timeout: 15 * 60_000 }, async () => {
		const steps = await conformance(awsAdapter(), {
			credentials: creds({
				accessKeyId: process.env.TRAMLINE_AWS_KEY_ID!,
				secretAccessKey: process.env.TRAMLINE_AWS_SECRET!
			}),
			region: process.env.TRAMLINE_AWS_REGION ?? 'us-east-1',
			offer: 't3.micro',
			pollMs: 5_000
		});
		expect(steps).toContain('no orphans');
	});
});
