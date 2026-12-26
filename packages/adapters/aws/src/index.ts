import {
	AdapterError,
	cloudInit,
	defineAdapter,
	DISK_HINT,
	mapConcurrent,
	maybeMade,
	resizeStopped,
	type Offer,
	type ProviderNode,
	type Region,
	portSources
} from '@tramline/adapter-sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AwsClient, AwsError, filters, tags, type ClientOptions } from './client';
import { closePorts, detachPorts, openPorts, sweepPortGroups, type PortsMachine } from './firewall';
import {
	EGRESS_PER_GB,
	lowestSpot,
	onDemandPrices,
	PriceCache,
	SPOT_PRICES_FOR_MS,
	spotPrices,
	type SpotPrices
} from './pricing';
import { awsStorage } from './storage';
import { items, text, type XmlNode } from './xml';

/**
 * AWS EC2: one instance per node, from Canonical's latest Ubuntu 24.04 AMI,
 * in the region's default VPC with a public address. Instances have no IAM
 * role, so a compromised node has no AWS access, and their metadata service
 * needs IMDSv2 tokens with a hop limit of 1: a container on Docker's bridge
 * network, one hop further, can't reach it at all (and so can't read the
 * user data with the join token, or anything else about the machine).
 *
 * Instances and their volumes carry the `tramline` tag; the adapter only
 * ever terminates tagged instances. A security group opens the mesh port
 * (UDP 51820); an edge node also joins `tramline-edge`, which opens TCP 80
 * and 443. An instance whose services have public ports gets a group of its
 * own for them, `tramline-ports-<instance ID>` (see firewall.ts). See
 * docs/adapters/aws.md for the IAM policy.
 *
 * Offers carry on-demand Linux prices from the Price List API and the
 * lowest current spot price across the region's zones (see pricing.ts), or
 * null when the policy doesn't allow `pricing:GetProducts` or
 * `ec2:DescribeSpotPriceHistory`. A spot node is a one-time spot request
 * whose instance is terminated, not stopped, when AWS takes it back, so it
 * goes the way a terminated instance does: `getNode` returns null.
 */

export const TAG = 'tramline';
export const MESH_PORT = 51820;
export const SECURITY_GROUP = 'tramline-mesh';
/** The security group of instances that serve public domains, and its ports. */
export const EDGE_GROUP = 'tramline-edge';
export const EDGE_PORTS = [80, 443];
/** Canonical's account, which publishes the official Ubuntu AMIs. */
export const CANONICAL = '099720109477';
const UBUNTU = 'ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*';
/** The region every account can call to list the others. */
const HOME_REGION = 'us-east-1';
/** The address the metadata service (IMDSv2) gives the instance. */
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
		}),
	diskGb: z.coerce
		.number()
		.int()
		.min(8)
		.max(16_384)
		.default(40)
		.meta({ title: 'Disk size (GB)', description: DISK_HINT }),
	openMeshPort: z
		.boolean()
		.default(true)
		.meta({
			title: 'Open the mesh port',
			description: `Adds a security group, ${SECURITY_GROUP}, letting other nodes reach these instances on UDP ${MESH_PORT}.`
		})
});

export type AwsCredentials = z.infer<typeof credentials>;

/**
 * Current general-purpose x86 families worth offering, up to 16 vCPUs.
 * t3.micro is free-tier eligible. GPU instances come with 7d.
 */
const FAMILIES = ['t3', 't3a', 'm6i', 'm7i', 'm7i-flex', 'm7a', 'c7i', 'r7i'];
const SIZE = /^(t3a?|m6i|m7i|m7i-flex|m7a|c7i|r7i)\.(nano|micro|small|medium|large|\d*xlarge)$/;
const MAX_VCPUS = 16;

/** Where each region is, since the API only has its name. */
const PLACES: Record<string, string> = {
	'af-south-1': 'Cape Town',
	'ap-east-1': 'Hong Kong',
	'ap-northeast-1': 'Tokyo',
	'ap-northeast-2': 'Seoul',
	'ap-northeast-3': 'Osaka',
	'ap-south-1': 'Mumbai',
	'ap-south-2': 'Hyderabad',
	'ap-southeast-1': 'Singapore',
	'ap-southeast-2': 'Sydney',
	'ap-southeast-3': 'Jakarta',
	'ap-southeast-4': 'Melbourne',
	'ca-central-1': 'Canada',
	'ca-west-1': 'Calgary',
	'eu-central-1': 'Frankfurt',
	'eu-central-2': 'Zurich',
	'eu-north-1': 'Stockholm',
	'eu-south-1': 'Milan',
	'eu-south-2': 'Spain',
	'eu-west-1': 'Ireland',
	'eu-west-2': 'London',
	'eu-west-3': 'Paris',
	'il-central-1': 'Tel Aviv',
	'me-central-1': 'UAE',
	'me-south-1': 'Bahrain',
	'sa-east-1': 'São Paulo',
	'us-east-1': 'N. Virginia',
	'us-east-2': 'Ohio',
	'us-west-1': 'N. California',
	'us-west-2': 'Oregon'
};

function tagOf(instance: XmlNode, key: string) {
	const tag = items(instance, 'tagSet').find((t) => text(t, 'key') === key);
	return tag ? text(tag, 'value') : null;
}

/** A name for the Name tag: printable, at most 63 characters. */
export function instanceName(node: string) {
	return node.replace(/[^\w .:/=+@-]/g, '-').slice(0, 63) || 'tramline-node';
}

function toNode(instance: XmlNode, region: string): ProviderNode {
	const state = text(instance, 'instanceState', 'name');
	const id = text(instance, 'instanceId')!;
	return {
		id: `${region}/${id}`,
		name: tagOf(instance, 'Name') ?? id,
		region,
		status:
			state === 'running'
				? 'running'
				: state === 'pending'
					? 'provisioning'
					: state === 'stopping' || state === 'stopped'
						? 'stopped'
						: 'unknown',
		address: text(instance, 'ipAddress'),
		instructions: null
	};
}

/** `region/instance-id`, as `createNode` returns it. */
function splitId(id: string) {
	const match = id.match(/^([a-z]{2}(?:-[a-z]+)+-\d)\/(i-[0-9a-f]{8,17})$/);
	if (!match) throw new AdapterError(`${id} isn't an EC2 instance ID (region/i-…)`);
	return { region: match[1]!, instanceId: match[2]! };
}

/** Shortages and gaps worth trying the next availability zone for. */
const NEXT_ZONE = new Set(['InsufficientInstanceCapacity', 'Unsupported']);
/** AWS didn't say whether it did what was asked. */
const unanswered = (error: unknown) =>
	!(error instanceof AwsError) ||
	(error.status >= 500 && !(error.code && NEXT_ZONE.has(error.code)));

/** How long an instance may take to stop before a resize gives up. */
const STOP_TIMEOUT_MS = 10 * 60_000;

export function awsAdapter(
	options: ClientOptions & {
		keyPollMs?: number;
		stopPollMs?: number;
		/** How often a changed security group is looked at again; tests make it fast. */
		groupPollMs?: number;
	} = {}
) {
	const client = (creds: AwsCredentials) => new AwsClient(creds, options);
	const now = () => options.now?.() ?? new Date();
	const prices = new PriceCache(() => now().getTime());
	const spotCache = new PriceCache<SpotPrices>(() => now().getTime(), {
		forMs: SPOT_PRICES_FOR_MS,
		shared: false
	});

	async function regions(api: AwsClient) {
		const found = await api.call(HOME_REGION, 'DescribeRegions');
		return items(found, 'regionInfo').map((r) => text(r, 'regionName')!);
	}

	async function describe(api: AwsClient, id: string) {
		const { region, instanceId } = splitId(id);
		try {
			const found = await api.call(region, 'DescribeInstances', { 'InstanceId.1': instanceId });
			const instance = items(items(found, 'reservationSet')[0], 'instancesSet')[0];
			const state = text(instance, 'instanceState', 'name');
			// shutting-down only ever ends in terminated: a spot instance AWS took back, say
			if (!instance || state === 'terminated' || state === 'shutting-down') return null;
			return { region, instanceId, instance };
		} catch (error) {
			if (error instanceof AwsError && error.code === 'InvalidInstanceID.NotFound') return null;
			throw error;
		}
	}

	async function tagged(api: AwsClient, region: string, extra: Record<string, string[]> = {}) {
		const reservations = await api.all(region, 'DescribeInstances', 'reservationSet', {
			...filters({
				[`tag:${TAG}`]: ['node'],
				'instance-state-name': ['pending', 'running', 'stopping', 'stopped'],
				...extra
			}),
			MaxResults: '1000'
		});
		return reservations.flatMap((r) => items(r, 'instancesSet'));
	}

	/** What changing an instance's public ports needs to know about it. */
	const portsMachine = (found: {
		region: string;
		instanceId: string;
		instance: XmlNode;
	}): PortsMachine => ({
		region: found.region,
		instanceId: found.instanceId,
		vpcId: text(found.instance, 'vpcId')!,
		groups: items(found.instance, 'groupSet').map((g) => ({
			id: text(g, 'groupId')!,
			name: text(g, 'groupName') ?? ''
		}))
	});

	/**
	 * Deletes the public ports' groups of instances that are gone. Best effort:
	 * such a group opens nothing, so failing to delete it is no reason to fail
	 * what was asked, and the next call tries again.
	 */
	const sweep = (api: AwsClient, region: string, gone?: string) =>
		sweepPortGroups(
			api,
			region,
			async () => (await tagged(api, region)).map((i) => text(i, 'instanceId')!),
			gone
		).catch(() => {});

	async function latestUbuntu(api: AwsClient, region: string) {
		const images = await api.call(region, 'DescribeImages', {
			'Owner.1': CANONICAL,
			...filters({ name: [UBUNTU], state: ['available'], architecture: ['x86_64'] })
		});
		const newest = items(images, 'imagesSet').sort((a, b) =>
			(text(b, 'creationDate') ?? '').localeCompare(text(a, 'creationDate') ?? '')
		)[0];
		if (!newest) throw new AdapterError(`There is no Ubuntu 24.04 image in ${region}`);
		return { imageId: text(newest, 'imageId')!, rootDevice: text(newest, 'rootDeviceName') };
	}

	async function defaultSubnets(api: AwsClient, region: string) {
		const vpcs = await api.call(region, 'DescribeVpcs', filters({ isDefault: ['true'] }));
		const vpcId = text(items(vpcs, 'vpcSet')[0], 'vpcId');
		if (!vpcId) {
			throw new AdapterError(
				`${region} has no default VPC. Create one under VPC → Your VPCs → Actions → Create default VPC.`
			);
		}
		const subnets = await api.call(
			region,
			'DescribeSubnets',
			filters({ 'vpc-id': [vpcId], 'default-for-az': ['true'] })
		);
		const ids = items(subnets, 'subnetSet')
			.map((s) => ({ id: text(s, 'subnetId')!, zone: text(s, 'availabilityZone') ?? '' }))
			.sort((a, b) => a.zone.localeCompare(b.zone));
		if (!ids.length) throw new AdapterError(`The default VPC in ${region} has no subnets`);
		return { vpcId, subnets: ids };
	}

	async function findGroup(api: AwsClient, region: string, vpcId: string, name: string) {
		const found = await api.call(
			region,
			'DescribeSecurityGroups',
			filters({ 'group-name': [name], 'vpc-id': [vpcId] })
		);
		return text(items(found, 'securityGroupInfo')[0], 'groupId');
	}

	/** A security group in the VPC opening ports from anywhere, created the first time. */
	async function ensureGroup(
		api: AwsClient,
		region: string,
		vpcId: string,
		group: { name: string; description: string; protocol: string; ports: number[] }
	) {
		let groupId = await findGroup(api, region, vpcId, group.name);
		if (!groupId) {
			try {
				const created = await api.call(region, 'CreateSecurityGroup', {
					GroupName: group.name,
					GroupDescription: group.description,
					VpcId: vpcId,
					'TagSpecification.1.ResourceType': 'security-group',
					...tags('TagSpecification.1', { [TAG]: 'network' })
				});
				groupId = text(created, 'groupId')!;
			} catch (error) {
				if (error instanceof AwsError && error.code === 'InvalidGroup.Duplicate') {
					groupId = await findGroup(api, region, vpcId, group.name);
					if (!groupId) throw error;
				} else {
					throw error;
				}
			}
		}
		// one rule a call, so one that's already there doesn't stop the others
		for (const port of group.ports) {
			try {
				await api.call(region, 'AuthorizeSecurityGroupIngress', {
					GroupId: groupId,
					'IpPermissions.1.IpProtocol': group.protocol,
					'IpPermissions.1.FromPort': String(port),
					'IpPermissions.1.ToPort': String(port),
					'IpPermissions.1.IpRanges.1.CidrIp': '0.0.0.0/0',
					'IpPermissions.1.Ipv6Ranges.1.CidrIpv6': '::/0'
				});
			} catch (error) {
				if (!(error instanceof AwsError && error.code === 'InvalidPermission.Duplicate')) {
					throw error;
				}
			}
		}
		return groupId;
	}

	/** The mesh port's security group. */
	const ensureSecurityGroup = (api: AwsClient, region: string, vpcId: string) =>
		ensureGroup(api, region, vpcId, {
			name: SECURITY_GROUP,
			description: 'Tramline: the WireGuard mesh between nodes',
			protocol: 'udp',
			ports: [MESH_PORT]
		});

	async function listRegions(creds: AwsCredentials): Promise<Region[]> {
		return (await regions(client(creds)))
			.map((id) => ({ id, name: PLACES[id] ? `${id} (${PLACES[id]})` : id }))
			.sort((a, b) => a.id.localeCompare(b.id));
	}

	const adapter = defineAdapter({
		meta: {
			id: 'aws',
			name: 'Amazon Web Services',
			icon: 'cloud',
			description: 'EC2 instances in your AWS account'
		},
		credentials,
		capabilities: {
			spot: true,
			spotNotice: 'aws-imds',
			arch: ['amd64'],
			autoProvision: true,
			gpus: false,
			inventory: true,
			edgePorts: true,
			publicPorts: true,
			restart: true,
			// the instance stops and starts; without an Elastic IP its public IP changes
			resize: { shrink: true, growsDisk: false, addressMayChange: true }
		},

		async validate(creds) {
			const api = client(creds);
			await regions(api);
			// listing instances is the permission everything else starts from
			await api.call(HOME_REGION, 'DescribeInstances', { MaxResults: '5' });
		},

		listRegions,

		storage: awsStorage({
			client,
			clientFor: (key) => new AwsClient(key, options),
			listRegions,
			now,
			pollMs: options.keyPollMs
		}),

		async listOffers(creds, region): Promise<Offer[]> {
			const api = client(creds);
			if (!(await regions(api)).includes(region)) {
				throw new AdapterError(`There is no region called ${region} enabled for this account`);
			}
			const types = await api.all(region, 'DescribeInstanceTypes', 'instanceTypeSet', {
				...filters({
					'instance-type': FAMILIES.map((family) => `${family}.*`),
					'processor-info.supported-architecture': ['x86_64'],
					'bare-metal': ['false']
				}),
				MaxResults: '100'
			});
			const sizes = types
				.map((t) => ({
					name: text(t, 'instanceType')!,
					vcpus: Number(text(t, 'vCpuInfo', 'defaultVCpus')),
					memoryMb: Number(text(t, 'memoryInfo', 'sizeInMiB'))
				}))
				.filter((t) => SIZE.test(t.name) && t.vcpus <= MAX_VCPUS)
				.sort(
					(a, b) => a.vcpus - b.vcpus || a.memoryMb - b.memoryMb || a.name.localeCompare(b.name)
				);
			const names = sizes.map((t) => t.name);
			// never throw: without pricing:GetProducts or ec2:DescribeSpotPriceHistory
			// the prices are just unknown
			const [hourly, spot] = await Promise.all([
				prices.get(region, creds.accessKeyId, () => onDemandPrices(api, region, names)),
				spotCache.get(region, creds.accessKeyId, () => spotPrices(api, region, names, now()))
			]);
			return sizes.map((t) => ({
				id: t.name,
				region,
				name: t.name,
				vcpus: t.vcpus,
				memoryMb: t.memoryMb,
				diskGb: creds.diskGb,
				arch: 'amd64',
				gpu: null,
				hourly: hourly?.get(t.name) ?? null,
				// the cheapest zone's; a spot node tries that zone first
				spotHourly: lowestSpot(spot, t.name),
				egressPerGb: EGRESS_PER_GB
			}));
		},

		async createNode(creds, spec) {
			const api = client(creds);
			const region = spec.region;
			const name = instanceName(spec.name);
			if ((await tagged(api, region, { 'tag:Name': [name] })).length) {
				throw new AdapterError(`${region} already has a Tramline instance called ${name}`);
			}
			const { imageId, rootDevice } = await latestUbuntu(api, region);
			const { vpcId, subnets } = await defaultSubnets(api, region);
			if (spec.spot) {
				// cheapest zone first, by the prices the offer was shown with; unpriced zones last
				const zones = spotCache.peek(region, creds.accessKeyId)?.get(spec.offer);
				const price = (zone: string) => zones?.get(zone) ?? Infinity;
				subnets.sort((a, b) => price(a.zone) - price(b.zone) || 0);
			}
			const groupId = creds.openMeshPort ? await ensureSecurityGroup(api, region, vpcId) : null;
			const userData = cloudInit({
				url: spec.install.url,
				token: spec.install.token,
				publicAddress: METADATA_ADDRESS
			});
			let lastError: AwsError | null = null;
			for (const subnet of subnets) {
				// asked again with the same token, AWS answers with the same instance
				const clientToken = randomUUID();
				const launch = (params: Record<string, string>) =>
					api.call(region, 'RunInstances', { ...params, ClientToken: clientToken });
				try {
					const params = {
						ImageId: imageId,
						InstanceType: spec.offer,
						MinCount: '1',
						MaxCount: '1',
						UserData: Buffer.from(userData).toString('base64'),
						// one-time, terminated when AWS takes it back; no max price, so up to on-demand
						...(spec.spot
							? {
									'InstanceMarketOptions.MarketType': 'spot',
									'InstanceMarketOptions.SpotOptions.SpotInstanceType': 'one-time',
									'InstanceMarketOptions.SpotOptions.InstanceInterruptionBehavior': 'terminate'
								}
							: {}),
						'NetworkInterface.1.DeviceIndex': '0',
						'NetworkInterface.1.SubnetId': subnet.id,
						'NetworkInterface.1.AssociatePublicIpAddress': 'true',
						'NetworkInterface.1.DeleteOnTermination': 'true',
						...(groupId ? { 'NetworkInterface.1.SecurityGroupId.1': groupId } : {}),
						'BlockDeviceMapping.1.DeviceName': rootDevice ?? '/dev/sda1',
						'BlockDeviceMapping.1.Ebs.VolumeSize': String(creds.diskGb),
						'BlockDeviceMapping.1.Ebs.VolumeType': 'gp3',
						'BlockDeviceMapping.1.Ebs.Encrypted': 'true',
						'BlockDeviceMapping.1.Ebs.DeleteOnTermination': 'true',
						// tokens only, and not one hop further than the host: containers can't reach it
						'MetadataOptions.HttpEndpoint': 'enabled',
						'MetadataOptions.HttpTokens': 'required',
						'MetadataOptions.HttpPutResponseHopLimit': '1',
						'TagSpecification.1.ResourceType': 'instance',
						...tags('TagSpecification.1', { [TAG]: 'node', Name: name }),
						'TagSpecification.2.ResourceType': 'volume',
						...tags('TagSpecification.2', { [TAG]: 'node', Name: name })
					};
					const run = await launch(params).catch((error: unknown) => {
						// no answer, or a broken one: it may have been made
						if (unanswered(error)) return launch(params);
						throw error;
					});
					const instanceId = text(items(run, 'instancesSet')[0], 'instanceId')!;
					return {
						id: `${region}/${instanceId}`,
						name,
						region,
						status: 'provisioning' as const,
						address: null,
						instructions: null
					};
				} catch (error) {
					if (unanswered(error)) throw maybeMade(error, name);
					if (!(error instanceof AwsError && error.code && NEXT_ZONE.has(error.code))) throw error;
					lastError = error;
				}
			}
			throw new AdapterError(
				`No availability zone in ${region} can run a ${spec.spot ? 'spot ' : ''}${spec.offer} right now (${lastError?.message}). Try another size or region.`
			);
		},

		async getNode(creds, id) {
			const found = await describe(client(creds), id);
			if (!found || tagOf(found.instance, TAG) !== 'node') return null;
			return toNode(found.instance, found.region);
		},

		async listNodes(creds) {
			const api = client(creds);
			const perRegion = await mapConcurrent(await regions(api), 5, async (region) =>
				(await tagged(api, region)).map((instance) => toNode(instance, region))
			);
			return perRegion.flat().sort((a, b) => a.id.localeCompare(b.id));
		},

		async destroyNode(creds, id) {
			const api = client(creds);
			const found = await describe(api, id);
			if (!found) {
				// AWS took a spot instance back, say: its public ports' group is still there
				const { region, instanceId } = splitId(id);
				await sweep(api, region, instanceId);
				return;
			}
			const { region, instanceId } = found;
			if (tagOf(found.instance, TAG) !== 'node') {
				throw new AdapterError(`${instanceId} wasn't created by Tramline, so it was left alone`);
			}
			// a group can't be deleted while an instance uses it, and one that's terminating
			// does for minutes: taken off first, it can be deleted right after
			const reattach = await detachPorts(api, portsMachine(found)).catch(() => null);
			try {
				await api.call(region, 'TerminateInstances', { 'InstanceId.1': instanceId });
			} catch (error) {
				if (!(error instanceof AwsError && error.code === 'InvalidInstanceID.NotFound')) {
					// it's still running, so its ports stay as they were
					await reattach?.().catch(() => {});
					throw error;
				}
			}
			await sweep(api, region, instanceId);
		},

		async restart(creds, id) {
			const api = client(creds);
			const found = await describe(api, id);
			if (!found) throw new AdapterError(`There is no instance ${id}`);
			const { region, instanceId, instance } = found;
			if (tagOf(instance, TAG) !== 'node') {
				throw new AdapterError(`${instanceId} wasn't created by Tramline, so it was left alone`);
			}
			// a reboot falls back to a hard reboot when the OS doesn't shut down within
			// a few minutes; a stopped instance is started instead
			// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_RebootInstances.html
			const stopped = ['stopped', 'stopping'].includes(
				text(instance, 'instanceState', 'name') ?? ''
			);
			await api.call(region, stopped ? 'StartInstances' : 'RebootInstances', {
				'InstanceId.1': instanceId
			});
		},

		// stop, change the type, start: an EBS-backed instance keeps its volumes
		// https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/change-instance-type-of-ebs-backed-instance.html
		async resize(creds, id, offer) {
			const api = client(creds);
			const found = await describe(api, id);
			if (!found) throw new AdapterError(`There is no instance ${id}`);
			const { region, instanceId, instance } = found;
			if (tagOf(instance, TAG) !== 'node') {
				throw new AdapterError(`${instanceId} wasn't created by Tramline, so it was left alone`);
			}
			if (text(instance, 'instanceLifecycle') === 'spot') {
				throw new AdapterError(`${instanceId} is a spot instance, which can't change type`);
			}
			if (!SIZE.test(offer)) throw new AdapterError(`There is no size ${offer} in ${region}`);
			// checked before anything is stopped
			const types = await api
				.all(region, 'DescribeInstanceTypes', 'instanceTypeSet', { 'InstanceType.1': offer })
				.catch((error: unknown) => {
					if (error instanceof AwsError && error.code === 'InvalidInstanceType') return [];
					throw error;
				});
			const type = types.find((t) => text(t, 'instanceType') === offer);
			if (!type) throw new AdapterError(`There is no size ${offer} in ${region}`);
			const arch = items(type, 'processorInfo', 'supportedArchitectures').map((a) => text(a));
			if (arch.length && !arch.includes('x86_64')) {
				throw new AdapterError(
					`${offer} isn't an x86 size, so ${instanceId}'s disk won't boot on it`
				);
			}
			const state = text(instance, 'instanceState', 'name');
			const start = async () => {
				await api.call(region, 'StartInstances', { 'InstanceId.1': instanceId });
			};
			const current = text(instance, 'instanceType')!;
			if (current === offer) {
				// an earlier change may have left it off
				if (state === 'stopped') await start();
				return;
			}
			// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_StopInstances.html
			const stop = async () => {
				if (state === 'stopped') return;
				await api.call(region, 'StopInstances', { 'InstanceId.1': instanceId });
				const deadline = Date.now() + STOP_TIMEOUT_MS;
				for (;;) {
					const now = await describe(api, id);
					if (!now) throw new AdapterError(`${instanceId} went away while it was stopping`);
					if (text(now.instance, 'instanceState', 'name') === 'stopped') break;
					if (Date.now() > deadline) {
						throw new AdapterError(
							`${instanceId} didn't stop within ${STOP_TIMEOUT_MS / 60_000} minutes, so its type wasn't changed`
						);
					}
					await new Promise((r) => setTimeout(r, options.stopPollMs ?? 5_000));
				}
			};
			// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyInstanceAttribute.html
			const setType = async (size: string) => {
				await api.call(region, 'ModifyInstanceAttribute', {
					InstanceId: instanceId,
					'InstanceType.Value': size
				});
			};
			await resizeStopped({
				name: tagOf(instance, 'Name') ?? instanceId,
				stop,
				change: () => setType(offer),
				undo: () => setType(current),
				start,
				retryMs: options.stopPollMs
			});
		},

		async setEdge(creds, id, open) {
			const api = client(creds);
			const found = await describe(api, id);
			if (!found) {
				// a machine that's gone has nothing open
				if (open) throw new AdapterError(`There is no instance ${id}`);
				return;
			}
			const { region, instanceId, instance } = found;
			if (tagOf(instance, TAG) !== 'node') {
				throw new AdapterError(`${instanceId} wasn't created by Tramline, so it was left alone`);
			}
			const vpcId = text(instance, 'vpcId') ?? (await defaultSubnets(api, region)).vpcId;
			const edgeId = open
				? await ensureGroup(api, region, vpcId, {
						name: EDGE_GROUP,
						description: 'Tramline: edge nodes serve public domains',
						protocol: 'tcp',
						ports: EDGE_PORTS
					})
				: await findGroup(api, region, vpcId, EDGE_GROUP);
			const groups = items(instance, 'groupSet').map((g) => text(g, 'groupId')!);
			if (!edgeId || groups.includes(edgeId) === open) return;
			// the instance's whole list: tramline-mesh and any others stay
			const next = open ? [...groups, edgeId] : groups.filter((g) => g !== edgeId);
			await api.call(region, 'ModifyInstanceAttribute', {
				InstanceId: instanceId,
				...Object.fromEntries(next.map((g, i) => [`GroupId.${i + 1}`, g]))
			});
		},

		async setPorts(creds, id, ports) {
			const api = client(creds);
			const wanted = portSources(ports);
			const found = await describe(api, id);
			if (!found) {
				// a machine that's gone has nothing open
				if (wanted.length) throw new AdapterError(`There is no instance ${id}`);
				const { region, instanceId } = splitId(id);
				await sweep(api, region, instanceId);
				return;
			}
			if (tagOf(found.instance, TAG) !== 'node') {
				throw new AdapterError(
					`${found.instanceId} wasn't created by Tramline, so it was left alone`
				);
			}
			const machine = portsMachine(found);
			const pollMs = options.groupPollMs ?? 2_000;
			if (wanted.length) await openPorts(api, machine, wanted, pollMs);
			else await closePorts(api, machine, pollMs);
			await sweep(api, found.region);
		}
	});
	return adapter;
}

export const aws = awsAdapter();
