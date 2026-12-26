import { AdapterError, type PortSources } from '@tramline/adapter-sdk';
import { createHash } from 'node:crypto';
import { AzureError, find, type AzureClient } from './client';

/**
 * Services' public ports: rules in the region's security group, which all its
 * machines share, aimed at one machine through an application security group
 * of its own, `tramline-ports-<name>`, that only its NIC joins. A private
 * address would do as a target too, but Azure gives a deleted machine's to
 * the next one, which rules left behind would then open.
 *
 * A rule's name ends in a hash of what it opens, so a rule never changes: new
 * ones are made, then old ones deleted, and a port that stays never closes.
 * Every rule is changed on its own (`…/securityRules/<name>`), never by
 * writing the whole security group, which would replace other machines' rules.
 */

export const NETWORK_API = 'api-version=2024-05-01';
const TAG = 'tramline';
/** Port rules' priorities, clear of the mesh (1000) and edge (1010) rules; Azure's end at 4096. */
const PRIORITIES = { first: 2000, last: 4096 };

export interface SecurityRule {
	name: string;
	properties?: {
		protocol?: string;
		access?: string;
		direction?: string;
		priority?: number;
		sourcePortRange?: string;
		sourceAddressPrefix?: string;
		sourceAddressPrefixes?: string[];
		destinationPortRange?: string;
		destinationPortRanges?: string[];
		destinationApplicationSecurityGroups?: { id: string }[];
	};
}

/** Where the rules go. */
export interface Place {
	api: AzureClient;
	/** `resourceGroups/<group>/providers/Microsoft.Network`. */
	base: string;
	/** Between tries when Azure is busy with another change (default 2 seconds). */
	pollMs?: number;
}

interface Group {
	location: string;
	tags?: Record<string, string>;
}

export const portsGroupName = (vm: string) => `tramline-ports-${vm}`;
const groupPath = (place: Place, vm: string) =>
	`${place.base}/applicationSecurityGroups/${portsGroupName(vm)}`;
/** The ID of the machine's application security group, as Azure writes it in references. */
export const portsGroupId = (place: Place, vm: string) =>
	`/subscriptions/${place.api.subscription}/${groupPath(place, vm)}`;
const securityGroup = (place: Place, location: string) =>
	`${place.base}/networkSecurityGroups/tramline-${location}`;

const turns = new Map<string, Promise<unknown>>();

/**
 * One change at a time to a region's security group, which its machines share:
 * two at once could pick the same priority, or make the group over each other.
 */
export function securityGroupTurn<T>(
	place: Place,
	location: string,
	change: () => Promise<T>
): Promise<T> {
	const key = `${place.api.subscription}/${securityGroup(place, location)}`.toLowerCase();
	const turn = (turns.get(key) ?? Promise.resolve()).then(change, change);
	const done = turn
		.catch(() => {})
		.finally(() => {
			if (turns.get(key) === done) turns.delete(key);
		});
	turns.set(key, done);
	return turn;
}

/** A change to a network resource, asked again while Azure is busy with another one. */
export async function change(place: Place, method: 'PUT' | 'DELETE', path: string, body?: unknown) {
	for (let attempt = 1; ; attempt++) {
		try {
			await place.api.run(method, `${path}?${NETWORK_API}`, body);
			return;
		} catch (error) {
			if (!(error instanceof AzureError)) throw error;
			if (method === 'DELETE' && error.status === 404) return;
			const busy =
				error.status === 429 ||
				error.code === 'AnotherOperationInProgress' ||
				error.code === 'RetryableError';
			if (!busy || attempt === 10) throw error;
			await new Promise((resolve) => setTimeout(resolve, place.pollMs ?? 2_000));
		}
	}
}

const readGroup = (place: Place, vm: string) =>
	find<Group>(place.api, `${groupPath(place, vm)}?${NETWORK_API}`);

/** The machine's application security group, or null; throws when it's someone else's. */
export async function portsGroup(place: Place, vm: string) {
	const found = await readGroup(place, vm);
	if (found && !found.tags?.[TAG]) {
		throw new AdapterError(
			`The application security group ${portsGroupName(vm)} wasn't created by Tramline, so it was left alone`
		);
	}
	return found;
}

const isOwn = (vm: string, rule: SecurityRule) => {
	const prefix = `${portsGroupName(vm)}-`;
	return rule.name.startsWith(prefix) && /^[0-9a-f]{12}$/.test(rule.name.slice(prefix.length));
};
const isFor = (group: string, rule: SecurityRule) =>
	!!rule.properties?.destinationApplicationSecurityGroups?.some(
		(ref) => ref.id.toLowerCase() === group.toLowerCase()
	);

/** Leaves out blocks inside other blocks of the list, which add nothing to a rule. */
function outermost(sources: string[]) {
	const blocks = sources.map((source) => {
		const [address, bits] = source.split('/');
		const start = address!.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
		return { source, start, size: 2 ** (32 - Number(bits)) };
	});
	return blocks
		.filter(
			(b) =>
				!blocks.some(
					(o) => o.size > b.size && o.start <= b.start && b.start + b.size <= o.start + o.size
				)
		)
		.map((b) => b.source);
}

const list = (one?: string, many: string[] = []) =>
	JSON.stringify([...(one ? [one] : []), ...many].sort());

/** Still opens what it did when it was made, and nothing more. */
function intact(
	{ properties: found }: SecurityRule,
	made: NonNullable<SecurityRule['properties']>
) {
	return (
		found?.protocol?.toLowerCase() === 'tcp' &&
		found.access === 'Allow' &&
		found.direction === 'Inbound' &&
		found.sourcePortRange === '*' &&
		list(found.sourceAddressPrefix, found.sourceAddressPrefixes) ===
			list(made.sourceAddressPrefix, made.sourceAddressPrefixes) &&
		list(found.destinationPortRange, found.destinationPortRanges) ===
			list(undefined, made.destinationPortRanges)
	);
}

/**
 * Makes the rules for a machine exactly these, in the region's security group.
 * An empty list deletes them all.
 */
export async function setRules(place: Place, vm: string, location: string, ports: PortSources[]) {
	const { api } = place;
	const nsg = securityGroup(place, location);
	const target = portsGroupId(place, vm);
	const groups = new Map<string, string[]>();
	for (const { port, sources } of ports) {
		const key = outermost(sources).join(' ');
		groups.set(key, [...(groups.get(key) ?? []), String(port)]);
	}
	const wanted = [...groups].map(([key, open]) => {
		const sources = key.split(' ');
		const digest = createHash('sha256')
			.update(JSON.stringify([open, sources]))
			.digest('hex');
		return {
			name: `${portsGroupName(vm)}-${digest.slice(0, 12)}`,
			properties: {
				description: `Tramline: public ports of services on ${vm}`,
				protocol: 'Tcp',
				...(key === '0.0.0.0/0'
					? { sourceAddressPrefix: '*' }
					: { sourceAddressPrefixes: sources }),
				sourcePortRange: '*',
				destinationApplicationSecurityGroups: [{ id: target }],
				destinationPortRanges: open,
				access: 'Allow',
				direction: 'Inbound'
			}
		};
	});

	const read = async () => {
		const found = await find<Group & { properties: { securityRules?: SecurityRule[] } }>(
			api,
			`${nsg}?${NETWORK_API}`
		);
		if (wanted.length && !found?.tags?.[TAG]) {
			throw new AdapterError(
				`The security group tramline-${location} is missing or wasn't created by Tramline, so public ports weren't opened`
			);
		}
		return found?.properties.securityRules ?? [];
	};

	await securityGroupTurn(place, location, async () => {
		let rules = await read();
		// one with our name for other machines, or for this machine with another name
		const other = rules.find((r) => isOwn(vm, r) !== isFor(target, r));
		const refused = () =>
			new AdapterError(
				`The rule ${other!.name} in the security group tramline-${location} wasn't created by Tramline, so it was left alone. Delete it, then try again.`
			);
		if (other && wanted.length) throw refused();
		const old = rules.filter((r) => isOwn(vm, r) && isFor(target, r));

		for (const rule of wanted) {
			const found = old.find((r) => r.name === rule.name);
			if (found && intact(found, rule.properties)) continue;
			const tried = new Set<number>();
			for (;;) {
				const used = new Set([...rules.map((r) => r.properties?.priority), ...tried]);
				let priority = found?.properties?.priority ?? PRIORITIES.first;
				if (!found || tried.size) while (used.has(priority)) priority++;
				if (priority > PRIORITIES.last) {
					throw new AdapterError(
						`The security group tramline-${location} has no priority left between ${PRIORITIES.first} and ${PRIORITIES.last}, so public ports weren't opened. Delete rules you don't need.`
					);
				}
				const properties = { ...rule.properties, priority };
				try {
					await change(place, 'PUT', `${nsg}/securityRules/${rule.name}`, { properties });
					rules.push({ name: rule.name, properties });
					break;
				} catch (error) {
					// no two rules can have the same priority: someone else took it since
					// https://learn.microsoft.com/azure/virtual-network/network-security-groups-overview
					const taken = error instanceof AzureError && error.code === 'SecurityRuleConflict';
					if (!taken || tried.size === 10) throw error;
					tried.add(priority);
					rules = await read();
				}
			}
		}
		const names = new Set(wanted.map((r) => r.name));
		for (const { name } of old) {
			if (!names.has(name)) await change(place, 'DELETE', `${nsg}/securityRules/${name}`);
		}
		if (other) throw refused();
	});
}

/** Makes the rules for a machine, and the application security group they're for. */
export async function openPorts(place: Place, vm: string, location: string, ports: PortSources[]) {
	const found = await portsGroup(place, vm);
	const same = found?.location.toLowerCase() === location.toLowerCase();
	// a machine of the same name was in another region, and its cleanup didn't finish
	if (found && !same) await removePorts(place, vm);
	if (!same) {
		await change(place, 'PUT', groupPath(place, vm), {
			location,
			tags: { [TAG]: 'node' },
			properties: {}
		});
	}
	await setRules(place, vm, location, ports);
}

/**
 * Deletes a machine's rules, then its application security group. The group
 * is made first and goes last, so while there's anything left, it's found by it.
 * Someone else's group of that name is left alone, with nothing of ours in it.
 */
export async function removePorts(place: Place, vm: string) {
	const found = await readGroup(place, vm);
	if (!found?.tags?.[TAG]) return;
	await setRules(place, vm, found.location, []);
	await change(place, 'DELETE', groupPath(place, vm));
}
