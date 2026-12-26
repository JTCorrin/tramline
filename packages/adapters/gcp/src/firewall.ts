import { AdapterError, type PortSources } from '@tramline/adapter-sdk';
import { createHash } from 'node:crypto';
import { GoogleError, type GcpClient, type Operation } from './client';

/**
 * Services' public ports: a VM that has any gets a network tag of its own,
 * and firewall rules that open ports to that tag, one for each different list
 * of who may connect. The tag is made from the VM's zone and name, which only
 * one VM in the project can have at a time, so its rules can still be found,
 * and deleted, once the VM is gone.
 *
 * A rule's name holds a hash of what it opens, so a rule never changes: new
 * ones are made, then old ones deleted, and a port that stays never closes.
 */

const PREFIX = 'tramline-ports-';
const hash = (value: unknown, length: number) =>
	createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, length);

/** The network tag of one VM (`zone/name`): at most 63 characters, as rule names are too. */
export const portsTag = (id: string) => `${PREFIX}${hash(id, 16)}`;

interface Firewall {
	name: string;
	network?: string;
	description?: string;
	direction?: string;
	disabled?: boolean;
	priority?: number;
	allowed?: { IPProtocol: string; ports?: string[] }[];
	sourceRanges?: string[];
	sourceTags?: string[];
	sourceServiceAccounts?: string[];
	destinationRanges?: string[];
	targetTags?: string[];
}

/** A failure to manage firewall rules, with what to do about it. */
function explain(error: unknown) {
	if (!(error instanceof GoogleError) || error.status !== 403) return error;
	if (error.reason === 'accessNotConfigured') return error;
	if (/quota/i.test(error.reason ?? '')) {
		return new AdapterError(
			'The project’s quota of VPC firewall rules is used up, so services’ public ports can’t be opened. Delete rules you don’t need, or request more under IAM & Admin → Quotas.'
		);
	}
	return new AdapterError(
		'The service account can’t manage firewall rules, so services’ public ports can’t be opened or closed. Give it Compute Security Admin.'
	);
}

const last = (url: string) => url.split('/').pop()!;
const sorted = (values: string[] = []) => JSON.stringify([...values].sort());

/** Still opens what it did when it was made, and nothing more. */
const intact = (rule: Firewall, made: Required<Pick<Firewall, 'sourceRanges'>> & Firewall) =>
	!rule.disabled &&
	rule.direction === 'INGRESS' &&
	rule.priority === made.priority &&
	sorted(rule.sourceRanges) === sorted(made.sourceRanges) &&
	!rule.sourceTags?.length &&
	!rule.sourceServiceAccounts?.length &&
	!rule.destinationRanges?.length &&
	rule.allowed?.length === 1 &&
	rule.allowed[0]!.IPProtocol === 'tcp' &&
	sorted(rule.allowed[0]!.ports) === sorted(made.allowed![0]!.ports);

/** The rules made for a tag, and any with such a name that open something to other machines. */
async function rulesFor(api: GcpClient, tag: string) {
	const rules: Firewall[] = [];
	let page: string | undefined;
	let pages = 0;
	do {
		if (++pages > 200) throw new AdapterError('GCP firewalls listing exceeded 200 pages');
		const res = await api.get<{ items?: Firewall[]; nextPageToken?: string }>(
			`global/firewalls?maxResults=500${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`
		);
		rules.push(...(res.items ?? []).filter((r) => r.name.startsWith(`${tag}-`)));
		page = res.nextPageToken;
	} while (page);
	const ours = (r: Firewall) => r.targetTags?.length === 1 && r.targetTags[0] === tag;
	return { rules: rules.filter(ours), others: rules.filter((r) => !ours(r)) };
}

async function deleteRules(api: GcpClient, rules: Firewall[]) {
	for (const { name } of rules) {
		try {
			await api.wait(await api.call<Operation>('DELETE', `global/firewalls/${name}`));
		} catch (error) {
			if (!(error instanceof GoogleError && error.status === 404)) throw error;
		}
	}
}

/** Makes the rules for a VM's tag exactly these. An empty list deletes them all. */
export async function setRules(
	api: GcpClient,
	vm: { id: string; network: string },
	ports: PortSources[]
) {
	const tag = portsTag(vm.id);
	const groups = new Map<string, string[]>();
	for (const { port, sources } of ports) {
		const key = sources.join(' ');
		groups.set(key, [...(groups.get(key) ?? []), String(port)]);
	}
	const wanted = [...groups].map(([sources, open]) => ({
		name: `${tag}-${hash([vm.network, open, sources], 12)}`,
		description: `Tramline: public ports of services on ${vm.id}`,
		network: `global/networks/${vm.network}`,
		direction: 'INGRESS',
		priority: 1000,
		allowed: [{ IPProtocol: 'tcp', ports: open }],
		sourceRanges: sources.split(' '),
		targetTags: [tag]
	}));
	try {
		const { rules, others } = await rulesFor(api, tag);
		if (others.length) {
			throw new AdapterError(
				`The firewall rule ${others[0]!.name} wasn't created by Tramline, so it was left alone`
			);
		}
		for (const rule of wanted) {
			const found = rules.find((r) => r.name === rule.name);
			if (found && intact(found, rule) && last(found.network ?? '') === vm.network) continue;
			// PUT sets every field, so one someone changed is put right
			// https://docs.cloud.google.com/compute/docs/reference/rest/v1/firewalls/update
			await api.wait(
				await (found
					? api.call<Operation>('PUT', `global/firewalls/${rule.name}`, rule)
					: api.call<Operation>('POST', 'global/firewalls', rule))
			);
		}
		const names = new Set(wanted.map((r) => r.name));
		await deleteRules(
			api,
			rules.filter((r) => !names.has(r.name))
		);
	} catch (error) {
		throw explain(error);
	}
}

/**
 * Deletes the rules of a VM that's gone. An account whose service account
 * can't manage firewall rules never opened a port, so that's no failure
 * unless the VM had the tag.
 */
export async function forgetRules(api: GcpClient, id: string, hadTag: boolean) {
	try {
		await deleteRules(api, (await rulesFor(api, portsTag(id))).rules);
	} catch (error) {
		if (!hadTag && error instanceof GoogleError && error.status === 403) return;
		throw explain(error);
	}
}
