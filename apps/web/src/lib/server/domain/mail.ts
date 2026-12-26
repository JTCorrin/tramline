import {
	ChangeMail,
	MailAddress,
	parseReferences,
	type ChangedMail,
	type MailSettings,
	type ServiceConfig
} from '@tramline/contracts';
import { randomInt } from 'node:crypto';
import { AppError } from '../api/errors';
import { MAIL_SCRIPT } from '../templates/mail';
import { publicUrl } from '../settings';
import { requireInstance } from './access';
import type { Ctx } from './context';
import { referencedServices } from './resolve';
import { loadEnvironmentState } from './state';
import { appliedVariables, effectiveVariables, stage, stagedVariables } from './variables';

/**
 * A mail server's mailboxes and aliases. They're kept in the service's
 * variables, which its start script reads: `MAILBOX_*` holds an address, a
 * space and a password, and `MAIL_ALIASES` holds `from=to` pairs.
 */

const PREFIX = 'MAILBOX_';
const ALIASES = 'MAIL_ALIASES';

export const isMailServer = (config: Pick<ServiceConfig, 'deploy'>) =>
	!!config.deploy.files?.some((file) => file.path === MAIL_SCRIPT);

interface Mailbox {
	key: string;
	address: string;
	/** The variable its password is in: its own, or one it refers to. */
	passwordKey: string;
}

/** In the order the script reads them (`sort -V`), as the first one is the postmaster. */
const inOrder = (a: string, b: string) => {
	const split = (key: string) => key.match(/\d+|\D+/g) ?? [];
	const [x, y] = [split(a), split(b)];
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		if (x[i] === y[i]) continue;
		const [m, n] = [Number(x[i]), Number(y[i])];
		if (!Number.isNaN(m) && !Number.isNaN(n) && m !== n) return m - n;
		return x[i]! < y[i]! ? -1 : 1;
	}
	return x.length - y.length;
};

function parse(variables: Record<string, string>) {
	const mailboxes: Mailbox[] = [];
	const unreadable: string[] = [];
	const keys = Object.keys(variables).filter((key) => key.startsWith('MAILBOX'));
	for (const key of keys.sort(inOrder)) {
		const [, address = '', password = ''] = /^\s*(\S+)\s+(.*\S)\s*$/.exec(variables[key]!) ?? [];
		const parsed = MailAddress.safeParse(address);
		if (!parsed.success || !password) {
			unreadable.push(key);
			continue;
		}
		const [ref, ...more] = parseReferences(password);
		const refersTo =
			ref && !more.length && !ref.namespace && /^\$\{\{[^}]*\}\}$/.test(password) ? ref.key : null;
		mailboxes.push({ key, address: parsed.data, passwordKey: refersTo ?? key });
	}
	const aliases = new Map<string, string[]>();
	for (const pair of (variables[ALIASES] ?? '').split(/[\s,]+/).filter(Boolean)) {
		const at = pair.indexOf('=');
		if (at < 1 || at === pair.length - 1) continue;
		const from = pair.slice(0, at).toLowerCase();
		aliases.set(from, [...(aliases.get(from) ?? []), pair.slice(at + 1)]);
	}
	return { mailboxes, unreadable, aliases };
}

const writeAliases = (aliases: Map<string, string[]>) =>
	[...aliases].flatMap(([from, to]) => to.map((address) => `${from}=${address}`)).join(',');

function load(ctx: Ctx, serviceId: string, environmentId: string) {
	const { environment } = requireInstance(ctx, serviceId, environmentId);
	const state = loadEnvironmentState(ctx.db, ctx.secrets, environment);
	const svc = state.services.find((s) => s.service.id === serviceId)!;
	if (!isMailServer(svc.effective)) {
		throw new AppError('conflict', `${svc.service.name} isn't a mail server Tramline manages`);
	}
	return { state, svc };
}

export function get(ctx: Ctx, serviceId: string, environmentId: string): MailSettings {
	const { state, svc } = load(ctx, serviceId, environmentId);
	const applied = appliedVariables(ctx.db, ctx.secrets, environmentId, serviceId);
	const variables = effectiveVariables(ctx.db, ctx.secrets, environmentId, serviceId);
	const { set } = stagedVariables(ctx.db, ctx.secrets, environmentId, serviceId);
	const before = parse(applied);
	const now = parse(variables);

	const deployed = new Set(before.mailboxes.map((m) => m.address));
	const kept = new Set(now.mailboxes.map((m) => m.address));
	const webmail = state.services.find(
		(s) =>
			s.domain &&
			s.applied?.networking.publicDomain &&
			referencedServices({ server: s.effectiveVariables.MAIL_SERVER ?? '' }, s.service.name).has(
				svc.service.name
			)
	);
	return {
		hostname: variables.OVERRIDE_HOSTNAME || null,
		webmail: webmail ? publicUrl(ctx.settings, webmail.domain!) : null,
		mailboxes: [
			...now.mailboxes.map((m, i) => ({
				address: m.address,
				postmaster: i === 0,
				staged: !deployed.has(m.address)
					? ('added' as const)
					: m.key in set || m.passwordKey in set
						? ('password' as const)
						: null
			})),
			...before.mailboxes
				.filter((m) => !kept.has(m.address))
				.map((m) => ({ address: m.address, postmaster: false, staged: 'removed' as const }))
		],
		aliases: [...now.aliases].map(([from, to]) => ({ from, to })),
		aliasesStaged: writeAliases(before.aliases) !== writeAliases(now.aliases),
		unreadable: now.unreadable
	};
}

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
/** 20 characters (over 110 bits), none easily mistaken for another when copied by hand. */
const generatePassword = () =>
	Array.from({ length: 20 }, () => LETTERS[randomInt(LETTERS.length)]).join('');

/** A variable for a new mailbox, named after it: `MAILBOX_ANN`. */
function newKey(address: string, variables: Record<string, string>) {
	const name =
		PREFIX +
		address
			.split('@')[0]!
			.toUpperCase()
			.replace(/[^A-Z0-9]/g, '_');
	for (let n = 1; ; n++) {
		const key = n === 1 ? name : `${name}_${n}`;
		if (!(key in variables)) return key;
	}
}

/** Stages one change, for the environment's next deploy. */
export function change(
	ctx: Ctx,
	serviceId: string,
	environmentId: string,
	input: ChangeMail
): ChangedMail {
	const parsed = ChangeMail.parse(input);
	load(ctx, serviceId, environmentId);
	const variables = effectiveVariables(ctx.db, ctx.secrets, environmentId, serviceId);
	const { mailboxes, aliases } = parse(variables);
	const set: Record<string, string> = {};
	const unset: string[] = [];
	const seal: string[] = [];
	let generated: string | null = null;

	if (parsed.action === 'alias') {
		if (mailboxes.some((m) => m.address === parsed.from)) {
			throw new AppError('conflict', `${parsed.from} is a mailbox, so it can't be an alias`);
		}
		const to = [...new Set(parsed.to)];
		if (to.includes(parsed.from)) {
			throw new AppError('validation_failed', `${parsed.from} can't go to itself`);
		}
		if (to.length) aliases.set(parsed.from, to);
		else aliases.delete(parsed.from);
		set[ALIASES] = writeAliases(aliases);
	} else if (parsed.action === 'add') {
		if (mailboxes.some((m) => m.address === parsed.address)) {
			throw new AppError('conflict', `${parsed.address} already has a mailbox`);
		}
		if (aliases.has(parsed.address)) {
			throw new AppError('conflict', `${parsed.address} is an alias: remove that first`);
		}
		const password = parsed.password ?? (generated = generatePassword());
		const key = newKey(parsed.address, variables);
		set[key] = `${parsed.address} ${password}`;
		seal.push(key);
	} else {
		const mailbox = mailboxes.find((m) => m.address === parsed.address);
		if (!mailbox) throw new AppError('not_found', `${parsed.address} has no mailbox here`);
		if (parsed.action === 'password') {
			const password = parsed.password ?? (generated = generatePassword());
			const own = mailbox.passwordKey === mailbox.key;
			set[mailbox.passwordKey] = own ? `${mailbox.address} ${password}` : password;
			seal.push(mailbox.passwordKey);
		} else {
			if (mailboxes.length === 1) {
				throw new AppError('conflict', 'A mail server needs a mailbox: add another one first');
			}
			unset.push(mailbox.key);
			if (mailbox.passwordKey !== mailbox.key) unset.push(mailbox.passwordKey);
			// mail to an alias that only went there would be refused as it arrives
			let changed = false;
			for (const [from, to] of aliases) {
				const left = to.filter((address) => address.toLowerCase() !== mailbox.address);
				if (left.length === to.length) continue;
				changed = true;
				if (left.length) aliases.set(from, left);
				else aliases.delete(from);
			}
			if (changed) set[ALIASES] = writeAliases(aliases);
		}
	}
	stage(ctx, { environmentId, serviceId, set, unset, seal });
	return { ...get(ctx, serviceId, environmentId), password: generated };
}
