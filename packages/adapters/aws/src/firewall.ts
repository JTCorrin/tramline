import { AdapterError, pollUntil, type PortSources } from '@tramline/adapter-sdk';
import { AwsError, filters, tags, type AwsClient } from './client';
import { items, text } from './xml';

/**
 * Services' public ports: a security group for each instance that has any,
 * `tramline-ports-<instance ID>`, attached next to its other groups. An
 * instance's groups add up, so the mesh and edge groups never notice.
 *
 * Its rules are made right before it's attached, and it's taken off before
 * it's deleted, so whichever step fails, what's open is either what was asked
 * for before or what is asked for now, or both, and asking again finishes it.
 */

const TAG = 'tramline';
/** The tag's value on these groups; the IAM policy lets only them be deleted. */
export const PORTS_TAG = 'ports';
const PREFIX = 'tramline-ports-';
export const portsGroupName = (instanceId: string) => `${PREFIX}${instanceId}`;

/** How long AWS may take to show a change it accepted; its API is eventually consistent. */
const SETTLE_MS = 60_000;

export interface PortsMachine {
	region: string;
	instanceId: string;
	vpcId: string;
	/** Every group it's in. */
	groups: { id: string; name: string }[];
}

interface Group {
	id: string;
	name: string;
	vpcId: string | null;
	ours: boolean;
}

const failed = (error: unknown, ...codes: string[]) =>
	error instanceof AwsError && !!error.code && codes.includes(error.code);

async function findGroups(api: AwsClient, region: string, by: Record<string, string[]>) {
	const found = await api.all(region, 'DescribeSecurityGroups', 'securityGroupInfo', {
		...filters(by),
		MaxResults: '1000'
	});
	return found.map((g): Group => ({
		id: text(g, 'groupId')!,
		name: text(g, 'groupName') ?? '',
		vpcId: text(g, 'vpcId'),
		ours: items(g, 'tagSet').some(
			(tag) => text(tag, 'key') === TAG && text(tag, 'value') === PORTS_TAG
		)
	}));
}

/** The instance's group for public ports, if it has one; throws when it's someone else's. */
async function ownGroup(api: AwsClient, machine: PortsMachine) {
	const name = portsGroupName(machine.instanceId);
	const [group] = await findGroups(api, machine.region, {
		'group-name': [name],
		'vpc-id': [machine.vpcId]
	});
	if (group && !group.ours) {
		throw new AdapterError(
			`The security group ${name} wasn't created by Tramline, so it was left alone`
		);
	}
	return group?.id ?? null;
}

/** Replaces the instance's whole list of groups, which can't be empty. */
async function setGroups(api: AwsClient, machine: PortsMachine, groups: string[]) {
	await api.call(machine.region, 'ModifyInstanceAttribute', {
		InstanceId: machine.instanceId,
		...Object.fromEntries(groups.map((g, i) => [`GroupId.${i + 1}`, g]))
	});
}

const ruleKey = (port: number | string, source: string) => `tcp ${port}-${port} ${source}`;

/**
 * Makes the group's inbound rules exactly these: new ones are added before
 * old ones go, so a port that stays never closes. It reads them again until
 * they are, since for a default VPC AWS answers a revoke that matched nothing
 * without an error.
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_RevokeSecurityGroupIngress.html
 */
async function setRules(
	api: AwsClient,
	region: string,
	groupId: string,
	wanted: PortSources[],
	pollMs: number
) {
	const authorize = (missing: PortSources[]) =>
		api.call(region, 'AuthorizeSecurityGroupIngress', {
			GroupId: groupId,
			...Object.fromEntries(
				missing.flatMap(({ port, sources }, i) => {
					const rule = `IpPermissions.${i + 1}`;
					return [
						[`${rule}.IpProtocol`, 'tcp'],
						[`${rule}.FromPort`, String(port)],
						[`${rule}.ToPort`, String(port)],
						...sources.map((source, j) => [`${rule}.IpRanges.${j + 1}.CidrIp`, source])
					];
				})
			)
		});
	const revoke = (ids: string[]) =>
		api.call(region, 'RevokeSecurityGroupIngress', {
			GroupId: groupId,
			...Object.fromEntries(ids.map((id, i) => [`SecurityGroupRuleId.${i + 1}`, id]))
		});
	const change = async () => {
		const rules = (
			await api.all(region, 'DescribeSecurityGroupRules', 'securityGroupRuleSet', {
				...filters({ 'group-id': [groupId] }),
				MaxResults: '1000'
			})
		).filter((rule) => text(rule, 'isEgress') !== 'true');
		const keep = new Set(wanted.flatMap((p) => p.sources.map((s) => ruleKey(p.port, s))));
		const have = new Set<string>();
		const extra: string[] = [];
		for (const rule of rules) {
			// a rule for IPv6, a prefix list or another group has no cidrIpv4, so it's never kept
			const key = `${text(rule, 'ipProtocol')} ${text(rule, 'fromPort')}-${text(rule, 'toPort')} ${text(rule, 'cidrIpv4')}`;
			if (keep.has(key)) have.add(key);
			else extra.push(text(rule, 'securityGroupRuleId')!);
		}
		const missing = wanted
			.map(({ port, sources }) => ({
				port,
				sources: sources.filter((s) => !have.has(ruleKey(port, s)))
			}))
			.filter((p) => p.sources.length);
		if (!missing.length && !extra.length) return true;
		if (missing.length) {
			try {
				await authorize(missing);
			} catch (error) {
				// old and new don't fit together: the old go first, and those that stay still do
				if (!extra.length || !failed(error, 'RulesPerSecurityGroupLimitExceeded')) throw error;
				await revoke(extra);
				await authorize(missing);
				return null;
			}
		}
		if (extra.length) await revoke(extra);
		return null;
	};
	await pollUntil(
		() =>
			change().catch((error: unknown) => {
				// AWS doesn't show, or know, everything that was just made or removed yet
				const settling = failed(
					error,
					'InvalidGroup.NotFound',
					'InvalidPermission.Duplicate',
					'InvalidPermission.NotFound',
					'InvalidSecurityGroupRuleId.NotFound'
				);
				if (settling) return null;
				throw error;
			}),
		{
			pollMs,
			timeoutMs: SETTLE_MS,
			timeoutMessage: `AWS didn't show the new rules of ${groupId} within a minute, so public ports may not be as they should`
		}
	);
}

export async function openPorts(
	api: AwsClient,
	machine: PortsMachine,
	wanted: PortSources[],
	pollMs: number
) {
	const { region, instanceId, vpcId } = machine;
	let groupId = await ownGroup(api, machine);
	if (!groupId) {
		try {
			const created = await api.call(region, 'CreateSecurityGroup', {
				GroupName: portsGroupName(instanceId),
				GroupDescription: `Tramline: public ports of services on ${instanceId}`,
				VpcId: vpcId,
				'TagSpecification.1.ResourceType': 'security-group',
				...tags('TagSpecification.1', { [TAG]: PORTS_TAG })
			});
			groupId = text(created, 'groupId')!;
		} catch (error) {
			if (!failed(error, 'InvalidGroup.Duplicate')) throw error;
			// made by a call whose answer was lost
			groupId = await ownGroup(api, machine);
			if (!groupId) throw error;
		}
	}
	await setRules(api, region, groupId, wanted, pollMs);
	const groups = machine.groups.map((g) => g.id);
	if (!groups.includes(groupId)) await setGroups(api, machine, [...groups, groupId]);
}

export async function closePorts(api: AwsClient, machine: PortsMachine, pollMs: number) {
	const { region, instanceId } = machine;
	const groupId = await ownGroup(api, machine);
	if (!groupId) return;
	const others = machine.groups.map((g) => g.id).filter((g) => g !== groupId);
	if (!others.length) {
		// an instance has to be in some group: this one stays, and opens nothing
		await setRules(api, region, groupId, [], pollMs);
		return;
	}
	if (others.length < machine.groups.length) await setGroups(api, machine, others);
	await pollUntil(
		async () => {
			try {
				await api.call(region, 'DeleteSecurityGroup', { GroupId: groupId });
				return true;
			} catch (error) {
				if (failed(error, 'InvalidGroup.NotFound')) return true;
				// AWS may take a moment to see that the instance has left it
				if (failed(error, 'DependencyViolation')) return null;
				throw error;
			}
		},
		{
			pollMs,
			timeoutMs: SETTLE_MS,
			timeoutMessage: `${instanceId}'s public ports are closed, but its security group ${portsGroupName(instanceId)} is still used by something else, so it wasn't deleted`
		}
	);
}

/**
 * Takes the group off an instance about to be terminated. Returns how to put
 * it back, or null when there was nothing to take off.
 */
export async function detachPorts(api: AwsClient, machine: PortsMachine) {
	const name = portsGroupName(machine.instanceId);
	const others = machine.groups.filter((g) => g.name !== name).map((g) => g.id);
	if (!others.length || others.length === machine.groups.length) return null;
	await setGroups(api, machine, others);
	return () =>
		setGroups(
			api,
			machine,
			machine.groups.map((g) => g.id)
		);
}

/**
 * Deletes Tramline's groups for public ports whose instance is gone. One an
 * instance still has is never touched, even before it's attached: the groups
 * are listed before the instances, and an instance exists before its group.
 */
export async function sweepPortGroups(
	api: AwsClient,
	region: string,
	liveInstances: () => Promise<string[]>,
	/** An instance known to be gone, which AWS may still list for a moment. */
	gone?: string
) {
	const groups = (await findGroups(api, region, { [`tag:${TAG}`]: [PORTS_TAG] })).filter((g) =>
		g.name.startsWith(PREFIX)
	);
	if (!groups.length) return;
	const live = new Set(await liveInstances());
	if (gone) live.delete(gone);
	for (const group of groups) {
		if (live.has(group.name.slice(PREFIX.length))) continue;
		// refused while a terminating instance still uses it; a later call gets it
		await api.call(region, 'DeleteSecurityGroup', { GroupId: group.id }).catch(() => {});
	}
}
