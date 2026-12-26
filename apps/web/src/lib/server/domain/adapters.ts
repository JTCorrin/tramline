import {
	cloudInit,
	mergeCredentials,
	publicCredentials,
	type ComputeAdapter,
	type MachinePort
} from '@tramline/adapter-sdk';
import type {
	AdapterAccount,
	AdapterOffer,
	AdapterRegion,
	CreateAdapterAccount,
	LeftoverMachine,
	ProvisioningNode,
	ProvisionNode,
	UpdateAdapterAccount
} from '@tramline/contracts';
import { ProvisionNode as ProvisionSchema } from '@tramline/contracts';
import { and, asc, count, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { AppError, notFound } from '../api/errors';
import { getAdapter } from '../adapters/registry';
import type { DbOrTx } from '../db/client';
import {
	adapterAccount,
	bucket,
	bucketStorage,
	joinToken,
	node,
	nodePool,
	service,
	type OfferGpu
} from '../db/schema';
import { newId } from '../ids';
import { notifyNodes } from '../nodes/bus';
import { hashToken, meshEndpointFor } from '../nodes/registry';
import { requireInstallAdmin } from './admins';
import type { Ctx } from './context';
import { issueJoinToken } from './nodes';

/**
 * Adapter accounts: connections to Proxmox or a cloud that create machines.
 * They belong to the install, like nodes, so only install admins manage
 * them. Credentials are kept encrypted as one JSON object; secret fields are
 * never sent back.
 */

export type Row = typeof adapterAccount.$inferSelect;

function requireAdapter(id: string) {
	const adapter = getAdapter(id);
	if (!adapter)
		throw new AppError('validation_failed', `There is no ${id} adapter on this install`);
	if (id === 'manual') {
		throw new AppError('validation_failed', 'Machines you enroll yourself need no account');
	}
	return adapter;
}

export function requireAccount(ctx: Pick<Ctx, 'db'>, id: string) {
	const row = ctx.db.select().from(adapterAccount).where(eq(adapterAccount.id, id)).get();
	if (!row) throw notFound('Account');
	return row;
}

const decrypt = (ctx: Pick<Ctx, 'secrets'>, row: Row) =>
	JSON.parse(ctx.secrets.decrypt(row.credentials)) as Record<string, unknown>;

/** Nodes an account created: enrolled, or still waiting to. */
function usage(db: DbOrTx, accountId: string) {
	const nodes = db
		.select({ n: count() })
		.from(node)
		.where(eq(node.adapterAccountId, accountId))
		.get()!.n;
	const waiting = db
		.select({ n: count() })
		.from(joinToken)
		.where(and(eq(joinToken.adapterAccountId, accountId), isNull(joinToken.usedAt)))
		.get()!.n;
	return nodes + waiting;
}

function toDto(ctx: Ctx, row: Row): AdapterAccount {
	const adapter = getAdapter(row.adapter);
	const creds = decrypt(ctx, row);
	return {
		id: row.id,
		adapter: row.adapter,
		name: row.name,
		// an adapter no longer installed: show nothing rather than guess what's secret
		credentials: adapter ? publicCredentials(adapter.credentials, creds) : {},
		nodes: usage(ctx.db, row.id),
		createdAt: row.createdAt.toISOString()
	};
}

function nameTaken(ctx: Ctx, name: string, except?: string) {
	const row = ctx.db
		.select({ id: adapterAccount.id })
		.from(adapterAccount)
		.where(eq(adapterAccount.name, name))
		.get();
	return !!row && row.id !== except;
}

export function listAccounts(ctx: Ctx): AdapterAccount[] {
	requireInstallAdmin(ctx, 'see compute accounts');
	return ctx.db
		.select()
		.from(adapterAccount)
		.orderBy(asc(adapterAccount.createdAt))
		.all()
		.map((row) => toDto(ctx, row));
}

export function createAccount(ctx: Ctx, input: CreateAdapterAccount): AdapterAccount {
	requireInstallAdmin(ctx, 'connect compute accounts');
	const adapter = requireAdapter(input.adapter);
	if (nameTaken(ctx, input.name)) {
		throw new AppError('conflict', `There is already an account called ${input.name}`);
	}
	const creds = mergeCredentials(adapter.credentials, input.credentials, null);
	const row = ctx.db
		.insert(adapterAccount)
		.values({
			id: newId('adapterAccount'),
			adapter: adapter.meta.id,
			name: input.name,
			credentials: ctx.secrets.encrypt(JSON.stringify(creds)),
			createdBy: ctx.userId
		})
		.returning()
		.get();
	return toDto(ctx, row);
}

/** Renames an account or changes its credentials; secret fields left blank keep their value. */
export function updateAccount(ctx: Ctx, id: string, input: UpdateAdapterAccount): AdapterAccount {
	requireInstallAdmin(ctx, 'change compute accounts');
	const row = requireAccount(ctx, id);
	const changes: Partial<Row> = {};
	if (input.name !== undefined && input.name !== row.name) {
		if (nameTaken(ctx, input.name, id)) {
			throw new AppError('conflict', `There is already an account called ${input.name}`);
		}
		changes.name = input.name;
	}
	if (input.credentials) {
		const adapter = requireAdapter(row.adapter);
		const creds = mergeCredentials(adapter.credentials, input.credentials, decrypt(ctx, row));
		changes.credentials = ctx.secrets.encrypt(JSON.stringify(creds));
	}
	const updated = Object.keys(changes).length
		? ctx.db.update(adapterAccount).set(changes).where(eq(adapterAccount.id, id)).returning().get()!
		: row;
	return toDto(ctx, updated);
}

/** Refused while the account has nodes: removing them is what destroys their machines. */
export function removeAccount(ctx: Ctx, id: string) {
	requireInstallAdmin(ctx, 'remove compute accounts');
	const row = requireAccount(ctx, id);
	const pool = ctx.db
		.select({ name: nodePool.name })
		.from(nodePool)
		.where(eq(nodePool.adapterAccountId, id))
		.get();
	if (pool) {
		throw new AppError(
			'conflict',
			`The node pool ${pool.name} uses ${row.name}. Remove the pool first.`
		);
	}
	const buckets = ctx.db
		.select({ name: service.name })
		.from(bucketStorage)
		.innerJoin(service, eq(service.id, bucketStorage.serviceId))
		.where(eq(bucketStorage.accountId, id))
		.all();
	if (buckets.length) {
		throw new AppError(
			'conflict',
			`${row.name} holds the bucket${buckets.length === 1 ? '' : 's'} ${buckets.map((b) => b.name).join(', ')}. Delete ${buckets.length === 1 ? 'it' : 'them'} first.`
		);
	}
	const leftover = ctx.db
		.select({ id: bucket.id })
		.from(bucket)
		.where(eq(bucket.accountId, id))
		.get();
	if (leftover) {
		throw new AppError(
			'conflict',
			`${row.name} is still deleting buckets. Try again once they're gone.`
		);
	}
	const used = usage(ctx.db, id);
	if (used) {
		throw new AppError(
			'conflict',
			`${row.name} still has ${used} node${used === 1 ? '' : 's'}. Remove ${used === 1 ? 'it' : 'them'} first, so ${used === 1 ? 'its machine is' : 'their machines are'} destroyed.`
		);
	}
	ctx.db.transaction((tx) => {
		// join tokens it used long ago keep no link to it
		tx.update(joinToken)
			.set({ adapterAccountId: null })
			.where(eq(joinToken.adapterAccountId, id))
			.run();
		tx.delete(adapterAccount).where(eq(adapterAccount.id, id)).run();
	});
}

/** An account's adapter, with its credentials decrypted and checked. */
export function connect(ctx: Pick<Ctx, 'secrets'>, row: Row) {
	const adapter = getAdapter(row.adapter);
	if (!adapter) {
		throw new AppError(
			'conflict',
			`${row.name} uses the ${row.adapter} adapter, which this install no longer has`
		);
	}
	return { adapter, creds: adapter.credentials.parse(decrypt(ctx, row)) };
}

/** Runs an adapter call, turning its failure into a message about the account. */
export async function call<T>(row: Row, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof AppError) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		throw new AppError('conflict', `${row.name}: ${reason}`);
	}
}

/** "Test connection": the adapter checks the credentials against the provider. */
export async function testAccount(ctx: Ctx, id: string) {
	requireInstallAdmin(ctx, 'test compute accounts');
	const row = requireAccount(ctx, id);
	const { adapter, creds } = connect(ctx, row);
	await call(row, () => adapter.validate(creds));
	return { ok: true };
}

export async function regions(ctx: Ctx, id: string): Promise<AdapterRegion[]> {
	requireInstallAdmin(ctx, 'add nodes');
	const row = requireAccount(ctx, id);
	const { adapter, creds } = connect(ctx, row);
	return call(row, () => adapter.listRegions(creds));
}

/** Regions an account's object storage can make buckets in. */
export async function storageRegions(ctx: Ctx, id: string): Promise<AdapterRegion[]> {
	requireInstallAdmin(ctx, 'put buckets on a compute account');
	const row = requireAccount(ctx, id);
	const { adapter, creds } = connect(ctx, row);
	if (!adapter.storage) throw new AppError('validation_failed', `${row.name} can't make buckets`);
	const storage = adapter.storage;
	return call(row, () => storage.listRegions(creds));
}

export async function offers(ctx: Ctx, id: string, region: string): Promise<AdapterOffer[]> {
	requireInstallAdmin(ctx, 'add nodes');
	const row = requireAccount(ctx, id);
	const { adapter, creds } = connect(ctx, row);
	const list = await call(row, () => adapter.listOffers(creds, region));
	return list.map((o) => ({ ...o, includedEgressGb: o.includedEgressGb ?? null }));
}

/**
 * Has an account's adapter create a machine that enrolls itself with a new
 * join token. The node appears once its agent joins; until then it's listed
 * as provisioning. If the adapter fails, the token goes too.
 */
export async function provision(ctx: Ctx, input: ProvisionNode, origin: string) {
	requireInstallAdmin(ctx, 'add nodes');
	const parsed = ProvisionSchema.parse(input);
	const row = requireAccount(ctx, parsed.account);
	return provisionMachine(ctx, row, parsed, origin);
}

/** Join tokens whose machine a provider is creating right now, by ID. */
const creating = new Map<string, string>();

/** A machine a provider is creating right now, whose ID a restart would lose. */
export const machineBeingCreated = (): string | null => creating.values().next().value ?? null;

/** `provision` without the permission check, for node pools growing by themselves. */
export async function provisionMachine(
	ctx: Ctx,
	row: Row,
	machine: {
		name: string;
		region: string;
		offer: string;
		cordoned: boolean;
		poolId?: string;
		/** The size's GPUs, when the caller knows them; looked up otherwise. */
		gpu?: OfferGpu | null;
		/** A spot machine, which the provider can take back. */
		spot?: boolean;
	},
	origin: string
) {
	const { adapter, creds } = connect(ctx, row);
	const spot = !!machine.spot;
	if (spot && !adapter.capabilities.spot) {
		throw new AppError('validation_failed', `${adapter.meta.name} doesn't make spot machines`);
	}
	// the driver won't say how much memory a GPU has, so it's kept from the size
	const gpu =
		machine.gpu !== undefined
			? machine.gpu
			: adapter.capabilities.gpus
				? await call(row, () => adapter.listOffers(creds, machine.region))
						.then((offers) => offers.find((o) => o.id === machine.offer)?.gpu ?? null)
						.catch(() => null)
				: null;
	const joining = issueJoinToken(ctx, { name: machine.name, cordoned: machine.cordoned }, origin, {
		adapterAccountId: row.id,
		region: machine.region,
		offer: machine.offer,
		offerGpu: gpu,
		spot,
		...(machine.poolId ? { poolId: machine.poolId } : {})
	});
	const { id: tokenId, url } = joining;
	const userData = cloudInit({ url, token: joining.token });
	const seedId = randomBytes(24).toString('base64url');
	ctx.db
		.update(joinToken)
		.set({ seedHash: hashToken(seedId), seed: ctx.secrets.encrypt(userData) })
		.where(eq(joinToken.id, tokenId))
		.run();
	creating.set(tokenId, machine.name);
	try {
		const created = await call(row, () =>
			adapter.createNode(creds, {
				name: machine.name,
				region: machine.region,
				offer: machine.offer,
				install: { url, token: joining.token, command: joining.command },
				userData,
				seedUrl: `${url}/api/agent/v1/seed/${seedId}/`,
				...(spot ? { spot } : {})
			})
		);
		const token = ctx.db
			.update(joinToken)
			.set({ providerNodeId: created.id })
			.where(eq(joinToken.id, tokenId))
			.returning({ nodeId: joinToken.nodeId })
			.get();
		if (!token) {
			// cancelled meanwhile, so nothing else knows of this machine
			await call(row, () => adapter.destroyNode(creds, created.id)).catch((error: AppError) => {
				throw new AppError(
					'conflict',
					`${machine.name} was cancelled, but its machine couldn't be destroyed. Destroy it under Compute accounts → Find leftovers. ${error.message}`
				);
			});
			throw new AppError('conflict', `${machine.name} was cancelled, and its machine destroyed`);
		}
		// it may have enrolled before the adapter answered
		if (token.nodeId) {
			ctx.db
				.update(node)
				.set({ providerNodeId: created.id })
				.where(eq(node.id, token.nodeId))
				.run();
		}
		return { id: tokenId, name: machine.name, expiresAt: joining.expiresAt, machine: created };
	} catch (error) {
		ctx.db.delete(joinToken).where(eq(joinToken.id, tokenId)).run();
		throw error;
	} finally {
		creating.delete(tokenId);
	}
}

/**
 * A file of a machine's cloud-init NoCloud seed, for adapters that hand it
 * a URL (Proxmox). Only while its join token can still be used: the user
 * data holds that token. The seed ID is the only credential.
 */
export function seedFile(
	db: DbOrTx,
	secrets: Pick<Ctx['secrets'], 'decrypt'>,
	seedId: string,
	file: string,
	now = new Date()
) {
	const token = db
		.select()
		.from(joinToken)
		.where(
			and(
				eq(joinToken.seedHash, hashToken(seedId)),
				isNull(joinToken.usedAt),
				gt(joinToken.expiresAt, now)
			)
		)
		.get();
	if (!token?.seed) return null;
	if (file === 'user-data') return secrets.decrypt(token.seed);
	// instance-id is required; a new one per machine makes cloud-init run its user data
	if (file === 'meta-data')
		return `instance-id: ${token.id}\nlocal-hostname: ${JSON.stringify(token.name)}\n`;
	// cloud-init asks for vendor data too; there is none
	if (file === 'vendor-data') return '';
	return null;
}

/** Machines adapters created that haven't enrolled, including ones whose token expired. */
export function provisioning(ctx: Ctx, now = new Date()): ProvisioningNode[] {
	requireInstallAdmin(ctx, 'see nodes being added');
	return ctx.db
		.select({ token: joinToken, account: adapterAccount })
		.from(joinToken)
		.innerJoin(adapterAccount, eq(adapterAccount.id, joinToken.adapterAccountId))
		.where(and(isNull(joinToken.usedAt), isNotNull(joinToken.adapterAccountId)))
		.orderBy(asc(joinToken.createdAt))
		.all()
		.map(({ token, account }) => ({
			id: token.id,
			name: token.name,
			account: { id: account.id, name: account.name, adapter: account.adapter },
			machine: token.providerNodeId,
			region: token.region,
			offer: token.offer,
			expiresAt: token.expiresAt.toISOString(),
			expired: token.expiresAt <= now,
			createdAt: token.createdAt.toISOString()
		}));
}

/** Destroys a machine that hasn't enrolled (or never will), and its join token. */
export async function cancelProvisioning(ctx: Ctx, id: string) {
	requireInstallAdmin(ctx, 'cancel nodes being added');
	const token = ctx.db
		.select()
		.from(joinToken)
		.where(
			and(eq(joinToken.id, id), isNull(joinToken.usedAt), isNotNull(joinToken.adapterAccountId))
		)
		.get();
	if (!token) throw notFound('Node being added');
	await destroyPending(ctx, token);
}

/**
 * Destroys a machine that hasn't enrolled, then forgets its join token. While
 * the provider is still creating it, only the token goes: `provisionMachine`
 * then destroys the machine as soon as it knows which one it is. If Tramline
 * restarted before it knew, the machine is found by its name.
 */
export async function destroyPending(ctx: Ctx, token: typeof joinToken.$inferSelect) {
	if (!creating.has(token.id)) {
		const row = requireAccount(ctx, token.adapterAccountId!);
		const id = token.providerNodeId ?? (await unclaimedNamed(ctx, row, token.name));
		if (id) {
			const { adapter, creds } = connect(ctx, row);
			await call(row, () => adapter.destroyNode(creds, id));
		}
	}
	ctx.db.delete(joinToken).where(eq(joinToken.id, token.id)).run();
}

/**
 * Machines an account's provider runs with Tramline's tag that no node, and
 * no machine still enrolling, accounts for: left over from a failed create,
 * a database restored from an older backup, or another install using the
 * same account.
 */
export async function leftovers(ctx: Ctx, id: string): Promise<LeftoverMachine[]> {
	requireInstallAdmin(ctx, 'look for leftover machines');
	return (await unclaimed(ctx, requireAccount(ctx, id))).map((m) => ({
		id: m.id,
		name: m.name,
		region: m.region,
		status: m.status,
		address: m.address
	}));
}

/** `leftovers` without the permission check. */
async function unclaimed(ctx: Pick<Ctx, 'db' | 'secrets'>, row: Row) {
	const { adapter, creds } = connect(ctx, row);
	if (!adapter.capabilities.inventory) return [];
	const machines = await call(row, () => adapter.listNodes(creds));
	const known = new Set([
		...ctx.db
			.select({ id: node.providerNodeId })
			.from(node)
			.where(eq(node.adapterAccountId, row.id))
			.all()
			.map((n) => n.id),
		...ctx.db
			.select({ id: joinToken.providerNodeId })
			.from(joinToken)
			.where(and(eq(joinToken.adapterAccountId, row.id), isNull(joinToken.usedAt)))
			.all()
			.map((t) => t.id)
	]);
	return machines.filter((m) => !known.has(m.id));
}

/**
 * Whether a provider's machine name is how it spells this node's name:
 * lowercased, other characters as hyphens, `tl-` before a leading digit, and
 * cut short where the provider limits names (Azure at 50 characters).
 */
export function namedFor(machine: string, nodeName: string) {
	const spell = (name: string) =>
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-|-$/g, '');
	const want = spell(nodeName);
	const got = spell(machine).replace(/^tl-(?=\d)/, '');
	return got === want || (got.length >= 40 && want.startsWith(got));
}

/** The one machine nothing accounts for that has this name, or null when there's none. */
async function unclaimedNamed(ctx: Pick<Ctx, 'db' | 'secrets'>, row: Row, name: string) {
	const matches = (await unclaimed(ctx, row)).filter((m) => namedFor(m.name, name));
	if (matches.length > 1) {
		throw new AppError(
			'conflict',
			`Tramline didn't record which machine is ${name}'s, and ${matches.length} machines on ${row.name} match its name. Destroy the right one under Compute accounts → Find leftovers, then try again.`
		);
	}
	return matches[0]?.id ?? null;
}

/**
 * The provider's ID for the machine behind a node, or null when it has none.
 * It's recorded once the adapter finishes creating the machine; if Tramline
 * restarted before that, the node can still enroll without it, so it's found
 * again among the account's unclaimed machines by name, and recorded.
 */
async function machineOf(
	ctx: Pick<Ctx, 'db' | 'secrets'>,
	row: Row,
	target: typeof node.$inferSelect
) {
	if (target.providerNodeId) return target.providerNodeId;
	const id = await unclaimedNamed(ctx, row, target.name);
	if (id) ctx.db.update(node).set({ providerNodeId: id }).where(eq(node.id, target.id)).run();
	return id;
}

/** Destroys a leftover machine; only one `leftovers` would list, never a node's. */
export async function destroyLeftover(ctx: Ctx, id: string, machineId: string) {
	const found = await leftovers(ctx, id);
	if (!found.some((m) => m.id === machineId)) throw notFound('Leftover machine');
	const row = requireAccount(ctx, id);
	const { adapter, creds } = connect(ctx, row);
	await call(row, () => adapter.destroyNode(creds, machineId));
}

/** An adapter that grows machines' disks itself. */
export const resizesDisks = (adapter: ComputeAdapter | undefined) =>
	!!adapter?.capabilities.diskResize && typeof adapter.resizeDisk === 'function';

/**
 * Grows the disk of the machine behind a node an adapter created, which then
 * restarts so its OS can use the room.
 */
export async function resizeMachineDisk(
	ctx: Ctx,
	target: typeof node.$inferSelect,
	sizeGb: number
) {
	if (!target.adapterAccountId) {
		throw new AppError(
			'conflict',
			`${target.name} was enrolled by hand, so grow its disk where it runs, then restart it`
		);
	}
	const row = requireAccount(ctx, target.adapterAccountId);
	const { adapter, creds } = connect(ctx, row);
	if (!resizesDisks(adapter)) {
		throw new AppError(
			'conflict',
			`Tramline can't grow disks on ${row.name} yet. Grow ${target.name}'s disk with the provider, then restart it.`
		);
	}
	const machine = await machineOf(ctx, row, target);
	if (!machine)
		throw new AppError('conflict', `${target.name}'s machine wasn't found on ${row.name}`);
	await call(row, () => (adapter as ComputeAdapter).resizeDisk!(creds, machine, sizeGb));
}

/**
 * Asks the provider for the public address of the machine behind a node an
 * adapter created, and when it has changed (a stop and start can give a
 * machine a new one), records it, so the mesh endpoint follows and the other
 * nodes get the new address. Called as the agent says hello, which it does
 * whenever it starts, so after any restart. Best effort: a provider that
 * can't be asked leaves things as they were.
 */
export async function refreshPublicAddress(ctx: Ctx, nodeId: string) {
	const target = ctx.db.select().from(node).where(eq(node.id, nodeId)).get();
	if (!target?.adapterAccountId || !target.providerNodeId) return;
	const row = requireAccount(ctx, target.adapterAccountId);
	const { adapter, creds } = connect(ctx, row);
	if (!adapter.capabilities.inventory) return;
	const machine = await call(row, () => adapter.getNode(creds, target.providerNodeId!));
	const address = machine?.address;
	if (!address || !/^\d{1,3}(\.\d{1,3}){3}$/.test(address) || address === target.publicAddress) {
		return;
	}
	const now = ctx.db.select().from(node).where(eq(node.id, nodeId)).get();
	if (!now) return;
	const meshEndpoint = meshEndpointFor(
		{ ...now, publicAddress: address },
		now.info?.mesh?.endpoint ?? null
	);
	ctx.db
		.update(node)
		.set({ publicAddress: address, meshEndpoint })
		.where(eq(node.id, nodeId))
		.run();
	if (meshEndpoint !== now.meshEndpoint) {
		console.log(
			`[nodes] ${now.name}'s public address is now ${address}; its mesh endpoint is ${meshEndpoint}`
		);
		notifyNodes();
	}
}

/** An adapter that changes its machines' sizes itself. */
export const resizesMachines = (adapter: ComputeAdapter | undefined) =>
	!!adapter?.capabilities.resize && typeof adapter.resize === 'function';

/**
 * Why a node's machine can't change size through its adapter at all, as
 * what the person should do instead; null when it can, given a size.
 */
export function cantResize(
	target: typeof node.$inferSelect,
	account: { name: string } | undefined,
	adapter: ComputeAdapter | undefined
) {
	const replace = `Add a node of the size you want, move ${target.name}'s services to it, then remove ${target.name}.`;
	if (!target.adapterAccountId || !account) {
		return `${target.name} was enrolled by hand, so change its size where it runs`;
	}
	if (target.poolId) {
		return `${target.name} is one of a pool's machines, which take the pool's sizes; change those instead`;
	}
	if (target.spot) return `${target.name} is a spot machine, whose size stays as it is. ${replace}`;
	if (target.offerGpu) return `${target.name} has a GPU, so its size stays as it is. ${replace}`;
	if (!target.region || !target.offer) {
		return `Tramline doesn't know ${target.name}'s size on ${account.name}. ${replace}`;
	}
	if (!resizesMachines(adapter)) {
		return `Tramline can't change the size of machines on ${account.name}. ${replace}`;
	}
	return null;
}

/**
 * The machine behind a node an adapter created, ready to resize, with the
 * sizes of its region: throws what the person should do instead when
 * Tramline can't.
 */
export async function machineToResize(ctx: Ctx, target: typeof node.$inferSelect) {
	const row = target.adapterAccountId ? requireAccount(ctx, target.adapterAccountId) : undefined;
	const connected = row && connect(ctx, row);
	const refused = cantResize(target, row, connected?.adapter);
	if (refused || !row || !connected) throw new AppError('conflict', refused!);
	const { adapter, creds } = connected;
	const machine = await machineOf(ctx, row, target);
	if (!machine) {
		throw new AppError('conflict', `${target.name}'s machine wasn't found on ${row.name}`);
	}
	return {
		account: row,
		capability: adapter.capabilities.resize!,
		offers: () => call(row, () => adapter.listOffers(creds, target.region!)),
		resize: (offer: string) =>
			call(row, () => (adapter as ComputeAdapter).resize!(creds, machine, offer))
	};
}

/** An adapter that restarts machines itself. */
export const restartsMachines = (adapter: ComputeAdapter | undefined) =>
	!!adapter?.capabilities.restart && typeof adapter.restart === 'function';

/**
 * The machine behind a node an adapter created, ready to restart: throws
 * what the person should do instead when Tramline can't.
 */
export async function machineToRestart(ctx: Ctx, target: typeof node.$inferSelect) {
	if (!target.adapterAccountId) {
		throw new AppError(
			'conflict',
			`${target.name} was enrolled by hand, so restart it where it runs`
		);
	}
	const row = requireAccount(ctx, target.adapterAccountId);
	const { adapter, creds } = connect(ctx, row);
	if (!restartsMachines(adapter)) {
		throw new AppError(
			'conflict',
			`Tramline can't restart machines on ${row.name}. Restart ${target.name} with the provider.`
		);
	}
	const machine = await machineOf(ctx, row, target);
	if (!machine) {
		throw new AppError('conflict', `${target.name}'s machine wasn't found on ${row.name}`);
	}
	return {
		account: row,
		restart: () => call(row, () => (adapter as ComputeAdapter).restart!(creds, machine))
	};
}

/** An adapter that opens and closes edge nodes' TCP 80 and 443 itself. */
export const opensEdgePorts = (adapter: ComputeAdapter | undefined) =>
	!!adapter?.capabilities.edgePorts && typeof adapter.setEdge === 'function';

/**
 * Opens (or closes) TCP 80 and 443 to the machine behind a node an adapter
 * created, before the node becomes (or stops being) an edge node. Nodes
 * whose adapter can't, enrolled by hand say, are left to the person.
 */
export async function setMachineEdge(ctx: Ctx, target: typeof node.$inferSelect, open: boolean) {
	if (!target.adapterAccountId) return;
	const row = requireAccount(ctx, target.adapterAccountId);
	const { adapter, creds } = connect(ctx, row);
	if (!opensEdgePorts(adapter)) return;
	const machine = await machineOf(ctx, row, target);
	if (!machine) return;
	await firewallTurn(target.id, () =>
		call(row, () => (adapter as ComputeAdapter).setEdge!(creds, machine, open))
	).catch((error: AppError) => {
		throw new AppError(
			'conflict',
			open
				? `Couldn't open TCP 80 and 443 on ${target.name}, so it isn't an edge node. ${error.message}`
				: `Couldn't close TCP 80 and 443 on ${target.name}, so it's still an edge node. ${error.message}`
		);
	});
}

/** An adapter that opens services' public ports in the provider's firewall itself. */
export const opensPublicPorts = (adapter: ComputeAdapter | undefined) =>
	!!adapter?.capabilities.publicPorts && typeof adapter.setPorts === 'function';

/** Sets which public ports the provider's firewall lets through to a node's machine. */
export async function setMachinePorts(
	ctx: Pick<Ctx, 'db' | 'secrets'>,
	target: typeof node.$inferSelect,
	ports: MachinePort[]
) {
	const row = requireAccount(ctx, target.adapterAccountId!);
	const { adapter, creds } = connect(ctx, row);
	const machine = await machineOf(ctx, row, target);
	if (!machine) {
		if (!ports.length) return;
		throw new AppError('conflict', `${target.name}'s machine wasn't found on ${row.name}`);
	}
	await firewallTurn(target.id, () =>
		call(row, () => (adapter as ComputeAdapter).setPorts!(creds, machine, ports))
	);
}

const firewallTurns = new Map<string, Promise<unknown>>();

/**
 * One change at a time to a machine's firewall: at some providers its edge
 * and public ports share one, which two changes at once would overwrite.
 */
function firewallTurn<T>(nodeId: string, change: () => Promise<T>): Promise<T> {
	const turn = (firewallTurns.get(nodeId) ?? Promise.resolve()).then(change, change);
	const done = turn
		.catch(() => {})
		.finally(() => {
			if (firewallTurns.get(nodeId) === done) firewallTurns.delete(nodeId);
		});
	firewallTurns.set(nodeId, done);
	return turn;
}

/**
 * Destroys the machine behind a node an adapter created, before the node is
 * forgotten. Nodes enrolled by hand have nothing to destroy.
 */
export async function destroyMachine(ctx: Ctx, target: typeof node.$inferSelect) {
	if (!target.adapterAccountId) return;
	const row = requireAccount(ctx, target.adapterAccountId);
	const { adapter, creds } = connect(ctx, row);
	const machine = await machineOf(ctx, row, target).catch((error: AppError) => {
		throw new AppError(
			'conflict',
			`Couldn't destroy ${target.name}'s machine, so the node was kept. ${error.message}`
		);
	});
	// gone already, or never made it: nothing to destroy
	if (!machine) return;
	await call(row, () => (adapter as ComputeAdapter).destroyNode(creds, machine)).catch(
		(error: AppError) => {
			throw new AppError(
				'conflict',
				`Couldn't destroy ${target.name}'s machine, so the node was kept. ${error.message}`
			);
		}
	);
}
