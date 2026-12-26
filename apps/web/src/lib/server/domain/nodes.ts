import type {
	CreatedJoinToken,
	CreateJoinToken,
	DrainResult,
	AdapterOffer,
	NodeSizes,
	NodeSummary,
	ResizeNode,
	ReplacedNodeToken,
	ResizeNodeDisk,
	UpdateNode
} from '@tramline/contracts';
import { ResizeNode as ResizeNodeSchema } from '@tramline/contracts';
import { and, asc, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { AppError, notFound } from '../api/errors';
import type { DbOrTx } from '../db/client';
import {
	adapterAccount,
	deployment,
	joinToken,
	node,
	nodeMetric,
	nodePool,
	service,
	serviceMove,
	volume
} from '../db/schema';
import type { MachineAction, OfferGpu } from '../db/schema';
import { newId } from '../ids';
import { notifyNodes } from '../nodes/bus';
import { buildsOf } from '../nodes/builders';
import { knowsRegistry, moveRegistry } from '../nodes/image-registry';
import { meshMembers, routes } from '../nodes/mesh';
import { heldOn } from '../nodes/gpus';
import { isLeaving, nodesOf, onNode, reservedOn, whileLeaving } from '../nodes/placement';
import {
	agentUpdateState,
	confirmHello,
	hashToken,
	meshEndpointFor,
	nodeStatus,
	revokeToken,
	rotateLocalToken
} from '../nodes/registry';
import { isInstallAdmin, requireInstallAdmin } from './admins';
import { requireSafeAgentUrl } from '../plain-http';
import type { Ctx } from './context';
import { getAdapter } from '../adapters/registry';
import {
	cantResize,
	destroyMachine,
	machineToResize,
	machineToRestart,
	opensEdgePorts,
	opensPublicPorts,
	resizeMachineDisk,
	resizesDisks,
	restartsMachines,
	setMachineEdge
} from './adapters';
import { currentMachineAction, machineBusy } from '../nodes/machine-action';
import { nodeCosts, nodeSpentThisMonth } from '../prices/costs';
import { copyDeployment } from './deployments';
import { agentUrl } from './public-access';

/** How long a join token can be used for. */
export const JOIN_TOKEN_TTL_MS = 60 * 60_000;

/** Deployments that hold a place on a node. */
const LIVE = ['building', 'deploying', 'active', 'crashed'] as const;

/** Nodes are shared by every organization on the install. */
export function list(ctx: Ctx): NodeSummary[] {
	const placed = ctx.db
		.select({
			nodeId: deployment.nodeId,
			replicaNodes: deployment.replicaNodes,
			replicaGpus: deployment.replicaGpus,
			config: deployment.config
		})
		.from(deployment)
		.where(inArray(deployment.status, [...LIVE]))
		.all();
	const members = meshMembers(ctx.db);
	const costs = nodeCosts(ctx.db);
	const spent = nodeSpentThisMonth(ctx.db);
	const poolRows = ctx.db
		.select({ id: nodePool.id, name: nodePool.name, builds: nodePool.builds })
		.from(nodePool)
		.all();
	const pools = new Map(poolRows.map((p) => [p.id, { id: p.id, name: p.name }]));
	const poolBuilds = new Map(poolRows.map((p) => [p.id, p]));
	const accounts = new Map(
		ctx.db
			.select({ id: adapterAccount.id, name: adapterAccount.name, adapter: adapterAccount.adapter })
			.from(adapterAccount)
			.all()
			.map((a) => [a.id, a])
	);
	return ctx.db
		.select()
		.from(node)
		.orderBy(asc(node.createdAt))
		.all()
		.map((row) => {
			const here = placed.filter((d) => nodesOf(d).includes(row.id));
			const reserved = here.map((d) => reservedOn(d, row.id));
			const me = members.find((m) => m.id === row.id);
			const reach = me && members.length > 1 ? routes(members, me) : null;
			const account = (row.adapterAccountId && accounts.get(row.adapterAccountId)) || null;
			return {
				id: row.id,
				name: row.name,
				status: nodeStatus(row),
				error: row.error,
				lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
				hostname: row.info?.hostname ?? null,
				dockerVersion: row.info?.docker?.version ?? null,
				features: row.info?.features ?? [],
				agent: agentSummary(row),
				adapter: row.adapter,
				account: account && { id: account.id, name: account.name },
				pool: (row.poolId && pools.get(row.poolId)) || null,
				spot: row.spot,
				reclaimedAt: row.reclaimedAt?.toISOString() ?? null,
				cpus: row.info?.cpus ?? null,
				memoryMb: row.info?.memoryMb ?? null,
				// the driver doesn't say how much memory a GPU has; the size it was created as does
				gpus: (row.info?.gpus ?? []).map((g) => ({
					model: g.model,
					vramMb: g.vramMb ?? (row.offerGpu?.vramGb ? row.offerGpu.vramGb * 1024 : null)
				})),
				gpuRuntime: row.info?.gpuRuntime ?? false,
				containment: row.containment ?? null,
				sshWatch: row.sshWatch ?? null,
				allocatedGpus: heldOn(here, row.id).size,
				allocatedMemoryMb: reserved.reduce((sum, r) => sum + r.memoryMb, 0),
				allocatedCpus: Math.round(reserved.reduce((sum, r) => sum + r.cpus, 0) * 100) / 100,
				deployments: here.length,
				cost: {
					...(costs.get(row.id) ?? { monthly: null, source: null }),
					spent: spent.get(row.id) ?? 0
				},
				cordoned: row.cordoned,
				draining: row.draining,
				edge: row.edge,
				registry: row.registry,
				builds: buildsOf(row, poolBuilds),
				edgePorts:
					account && row.providerNodeId && opensEdgePorts(getAdapter(account.adapter))
						? ('managed' as const)
						: ('manual' as const),
				publicPorts: {
					by:
						account && opensPublicPorts(getAdapter(account.adapter))
							? ('managed' as const)
							: ('manual' as const),
					open: row.machinePorts?.error ? [] : (row.machinePorts?.ports.map((p) => p.port) ?? []),
					error: row.machinePorts?.error ?? null
				},
				disk: latestDisk(ctx.db, row.id),
				diskResize:
					account && row.providerNodeId && resizesDisks(getAdapter(account.adapter))
						? ('managed' as const)
						: ('manual' as const),
				restart:
					account && row.providerNodeId && restartsMachines(getAdapter(account.adapter))
						? ('managed' as const)
						: ('manual' as const),
				resize: !row.adapterAccountId
					? ('manual' as const)
					: cantResize(row, account ?? undefined, account ? getAdapter(account.adapter) : undefined)
						? ('replace' as const)
						: ('managed' as const),
				machineAction: machineActionSummary(row),
				unconfirmed: row.unconfirmed
					? {
							cpus: row.unconfirmed.capacity?.cpus ?? null,
							memoryMb: row.unconfirmed.capacity?.memoryMb ?? null,
							gpus: row.unconfirmed.capacity ? (row.unconfirmed.capacity.gpus?.length ?? 0) : null,
							meshKey: !!row.unconfirmed.mesh,
							at: row.unconfirmed.at
						}
					: null,
				mesh: row.meshAddress
					? {
							address: row.meshAddress,
							endpoint: row.meshEndpoint,
							unreachable: reach?.unreachable.map((m) => m.name) ?? [],
							relayed: reach?.relayed.map((r) => ({ node: r.node.name, via: r.via.name })) ?? []
						}
					: null,
				createdAt: row.createdAt.toISOString()
			};
		});
}

/**
 * The nodes as `ctx` may see them. Everyone picks machines to run on, so
 * everyone sees them, but where they are on the network and what's wrong
 * with them is for the install's admins.
 */
export function visible(ctx: Ctx): NodeSummary[] {
	const all = list(ctx);
	const token = ctx.token && { ...ctx.token, installAdmin: ctx.token.scopes.includes('admin') };
	if (isInstallAdmin({ ...ctx, token })) return all;
	return all.map((n) => ({
		...n,
		hostname: null,
		error: n.error && "An install admin can see what's wrong with it",
		mesh: null,
		unconfirmed: null
	}));
}

function machineActionSummary(row: typeof node.$inferSelect): NodeSummary['machineAction'] {
	const action = currentMachineAction(row.machineAction, row.name);
	return (
		action && {
			kind: action.kind,
			state: action.state,
			error: action.error,
			requestedAt: action.requestedAt,
			offer: action.offer ?? null
		}
	);
}

function agentSummary(row: typeof node.$inferSelect): NodeSummary['agent'] {
	const update = agentUpdateState(row.agentUpdate);
	return {
		version: row.info?.agentVersion ?? null,
		image: row.info?.image ? row.info.image.id.replace(/^sha256:/, '').slice(0, 12) : null,
		canUpdate: !!row.info?.features?.includes('self-update'),
		update: update && {
			state: update.state,
			detail: update.detail,
			error: update.error,
			requestedAt: update.requestedAt,
			finishedAt: update.finishedAt,
			automatic: update.requestedBy === null
		}
	};
}

function nameTaken(db: DbOrTx, name: string, now: Date) {
	if (db.select({ id: node.id }).from(node).where(eq(node.name, name)).get()) return true;
	return !!db
		.select({ id: joinToken.id })
		.from(joinToken)
		.where(and(eq(joinToken.name, name), isNull(joinToken.usedAt), gt(joinToken.expiresAt, now)))
		.get();
}

/**
 * A one-time token for enrolling a machine; the response holds the only copy.
 * `origin` is where the new node reaches this install when no tunnel,
 * TRAMLINE_AGENT_URL or TRAMLINE_URL says otherwise.
 */
export function createJoinToken(
	ctx: Ctx,
	input: CreateJoinToken,
	origin: string,
	now = new Date()
): CreatedJoinToken {
	requireInstallAdmin(ctx, 'add nodes');
	const { name, token, expiresAt, command } = issueJoinToken(ctx, input, origin, {}, now);
	return { name, token, expiresAt, command };
}

/** Stores a join token, with what an adapter will record about the machine it makes. */
export function issueJoinToken(
	ctx: Ctx,
	input: CreateJoinToken,
	origin: string,
	adapter: {
		adapterAccountId?: string;
		region?: string;
		offer?: string;
		offerGpu?: OfferGpu | null;
		spot?: boolean;
		poolId?: string;
	},
	now = new Date()
) {
	if (nameTaken(ctx.db, input.name, now)) {
		throw new AppError('conflict', `There is already a node called ${input.name}`);
	}
	const url = agentUrl(ctx.db, ctx.settings) ?? origin.replace(/\/$/, '');
	requireSafeAgentUrl(ctx.settings, url);
	const token = `tljoin_${randomBytes(24).toString('base64url')}`;
	const expiresAt = new Date(now.getTime() + JOIN_TOKEN_TTL_MS);
	const id = newId('join');
	ctx.db
		.insert(joinToken)
		.values({
			id,
			tokenHash: hashToken(token),
			name: input.name,
			cordoned: input.cordoned ?? false,
			createdBy: ctx.userId,
			expiresAt,
			...adapter
		})
		.run();
	return {
		id,
		url,
		name: input.name,
		token,
		expiresAt: expiresAt.toISOString(),
		command: `curl -fsSL ${url}/install.sh | sudo sh -s -- --url ${url} --token ${token}`
	};
}

function requireNode(ctx: Ctx, id: string) {
	const row = ctx.db.select().from(node).where(eq(node.id, id)).get();
	if (!row) throw notFound('Node');
	return row;
}

/**
 * Cordoning stops new deployments landing on a node, and uncordoning also
 * ends a drain. An edge node serves every public domain: on a machine an
 * adapter created, the adapter opens TCP 80 and 443 to it first (or closes
 * them), and if it can't, nothing changes. The mesh endpoint is where other
 * nodes reach this one. Moving the image registry here starts it empty.
 */
export async function update(ctx: Ctx, id: string, input: UpdateNode) {
	requireInstallAdmin(ctx, 'change nodes');
	const row = requireNode(ctx, id);
	if (input.edge !== undefined && input.edge !== row.edge) {
		await setMachineEdge(ctx, row, input.edge);
	}
	if (input.builds !== undefined && row.poolId) {
		throw new AppError(
			'conflict',
			`${row.name} is a pool's machine: it does what its pool does with builds`
		);
	}
	if (input.builds !== undefined && input.builds !== row.builds) {
		ctx.db.update(node).set({ builds: input.builds }).where(eq(node.id, row.id)).run();
		notifyNodes();
	}
	if (input.registry && !row.registry) {
		if (!knowsRegistry(row)) {
			throw new AppError(
				'conflict',
				`${row.name}'s agent can't host the image registry: update it first`
			);
		}
		moveRegistry(ctx.db, row.id);
	}
	const changes = {
		...(input.cordoned === true ? { cordoned: true } : {}),
		...(input.cordoned === false ? { cordoned: false, draining: false } : {}),
		...(input.edge !== undefined ? { edge: input.edge } : {}),
		// one set here stays; clearing it hands the endpoint back to the agent and the provider
		...(input.meshEndpoint !== undefined
			? {
					meshEndpoint:
						input.meshEndpoint ??
						meshEndpointFor(
							{ ...row, meshEndpoint: null, meshEndpointPinned: false },
							row.info?.mesh?.endpoint ?? null
						),
					meshEndpointPinned: input.meshEndpoint !== null
				}
			: {}),
		...(input.monthlyCost !== undefined ? { monthlyCost: input.monthlyCost } : {})
	};
	if (Object.keys(changes).length) {
		ctx.db.update(node).set(changes).where(eq(node.id, id)).run();
	}
	notifyNodes();
	return list(ctx).find((n) => n.id === id)!;
}

/** The node's disk as its agent last measured it, from the newest minute of metrics. */
function latestDisk(db: DbOrTx, nodeId: string) {
	const row = db
		.select({ used: nodeMetric.diskUsed, total: nodeMetric.diskTotal })
		.from(nodeMetric)
		.where(and(eq(nodeMetric.nodeId, nodeId), eq(nodeMetric.step, 60)))
		.orderBy(desc(nodeMetric.bucket))
		.limit(1)
		.get();
	return row?.used != null && row.total
		? { usedMb: Math.round(row.used), totalMb: Math.round(row.total) }
		: null;
}

/**
 * Grows the disk of a machine Tramline created, through its provider. The
 * machine restarts so its OS can use the room: its services are down for a
 * minute or two, and come back by themselves.
 */
export async function resizeDisk(ctx: Ctx, id: string, input: ResizeNodeDisk) {
	requireInstallAdmin(ctx, 'resize disks');
	const row = requireNode(ctx, id);
	const disk = latestDisk(ctx.db, row.id);
	// the filesystem is a little smaller than the disk it's on
	if (disk && input.sizeGb * 1024 <= disk.totalMb) {
		throw new AppError(
			'validation_failed',
			`${row.name}'s disk is about ${Math.ceil(disk.totalMb / 1024)} GB already; choose a bigger size`
		);
	}
	await resizeMachineDisk(ctx, row, input.sizeGb);
	return list(ctx).find((n) => n.id === id)!;
}

/** Restarts and resizes still talking to a provider; tests wait for them. */
const underWay = new Set<Promise<void>>();

/** Resolves once every restart running now has finished with its provider. */
export async function machineActionsSettled() {
	await Promise.allSettled([...underWay]);
}

/**
 * Restarts the machine behind a node, through the provider that created
 * it, the way a reset button would: for a machine that stopped answering
 * (out of memory, say), or one that was stopped. Its services are down until
 * it's back, then come back by themselves, as Docker starts them again. The
 * provider is asked in the background; the node shows "Restarting…" until
 * its agent says hello again.
 */
export async function restart(ctx: Ctx, id: string) {
	requireInstallAdmin(ctx, 'restart nodes');
	const row = requireNode(ctx, id);
	refuseWhileBusy(row);
	const target = await machineToRestart(ctx, row);
	startMachineAction(ctx, row, { kind: 'restart' }, () => target.restart());
	return list(ctx).find((n) => n.id === id)!;
}

/**
 * Believes what the node's agent reported that was held back: its larger
 * size, or its new WireGuard key. For an admin who knows why it changed
 * (the machine was upgraded, or its agent reinstalled).
 */
export function confirm(ctx: Ctx, id: string) {
	requireInstallAdmin(ctx, 'change nodes');
	const row = requireNode(ctx, id);
	if (!confirmHello(ctx.db, row.id)) {
		throw new AppError('conflict', `${row.name} has nothing waiting to be confirmed`);
	}
	return list(ctx).find((n) => n.id === id)!;
}

/**
 * Replaces a node's token, for when it may have leaked. The old one stops
 * working at once, so the machine drops off until it enrolls again, with the
 * one-time replacement token in the returned command; it comes back as the
 * same node, with its workloads. The local node's agent reads its new token
 * from the data directory by itself.
 */
export function replaceToken(
	ctx: Ctx,
	id: string,
	origin: string,
	now = new Date()
): ReplacedNodeToken {
	requireInstallAdmin(ctx, 'change nodes');
	const row = requireNode(ctx, id);
	if (row.name === 'local') {
		rotateLocalToken(ctx.db, ctx.settings.dataDir, row.id);
		return { name: row.name, join: null };
	}
	// checked first: a refused replacement leaves the current token working
	const url = agentUrl(ctx.db, ctx.settings) ?? origin.replace(/\/$/, '');
	requireSafeAgentUrl(ctx.settings, url);
	return ctx.db.transaction((tx) => {
		revokeToken(tx, row.id);
		// an earlier replacement token that wasn't used goes too
		tx.delete(joinToken)
			.where(and(eq(joinToken.replaces, row.id), isNull(joinToken.usedAt)))
			.run();
		const token = `tljoin_${randomBytes(24).toString('base64url')}`;
		const expiresAt = new Date(now.getTime() + JOIN_TOKEN_TTL_MS);
		tx.insert(joinToken)
			.values({
				id: newId('join'),
				tokenHash: hashToken(token),
				name: row.name,
				replaces: row.id,
				createdBy: ctx.userId,
				expiresAt
			})
			.run();
		return {
			name: row.name,
			join: {
				name: row.name,
				token,
				expiresAt: expiresAt.toISOString(),
				// --replace: the agent there, and its volume with the old token and WireGuard key, go first
				command: `curl -fsSL ${url}/install.sh | sudo sh -s -- --url ${url} --token ${token} --replace`
			}
		};
	});
}

function refuseWhileBusy(row: typeof node.$inferSelect) {
	const action = currentMachineAction(row.machineAction, row.name);
	if (action && machineBusy(row.machineAction)) {
		throw new AppError(
			'conflict',
			`${row.name} is already ${action.kind === 'resize' ? 'changing size' : 'restarting'}`
		);
	}
}

/**
 * Records an action on a node's machine as `working`, and has the provider
 * do it in the background: then `waiting` for the agent's hello, after
 * `done`, or `failed` with the provider's error.
 */
function startMachineAction(
	ctx: Ctx,
	row: typeof node.$inferSelect,
	what: Pick<MachineAction, 'kind' | 'offer'>,
	work: () => Promise<void>,
	done?: () => void
) {
	const set = (action: MachineAction) => {
		ctx.db.update(node).set({ machineAction: action }).where(eq(node.id, row.id)).run();
		notifyNodes();
	};
	const base = {
		...what,
		requestedBy: ctx.userId,
		requestedAt: new Date().toISOString(),
		sentAt: null
	};
	set({ ...base, state: 'working', error: null });
	const run = work().then(
		() => {
			done?.();
			set({ ...base, state: 'waiting', error: null, sentAt: new Date().toISOString() });
		},
		(error: unknown) =>
			set({
				...base,
				state: 'failed',
				error: error instanceof Error ? error.message : String(error)
			})
	);
	underWay.add(run);
	void run.finally(() => underWay.delete(run));
}

/** Why a machine can't move from `current` to `size`, or null when it can. */
function sizeRefused(
	row: typeof node.$inferSelect,
	current: Pick<AdapterOffer, 'arch' | 'vcpus' | 'memoryMb' | 'diskGb'> | null,
	size: Pick<AdapterOffer, 'id' | 'arch' | 'vcpus' | 'memoryMb' | 'diskGb' | 'gpu'>,
	can: { shrink: boolean; growsDisk: boolean },
	account: string
) {
	if (size.id === row.offer) return `${row.name} is this size now`;
	if (size.gpu) return 'GPU sizes need a machine made for them: add a node of this size instead';
	const arch = current?.arch ?? (row.info?.arch === 'arm64' ? 'arm64' : 'amd64');
	if (size.arch !== arch) return `${row.name}'s disk is for ${arch}, and this size is ${size.arch}`;
	if (!current) return null;
	const smaller =
		size.vcpus < current.vcpus ||
		size.memoryMb < current.memoryMb ||
		(can.growsDisk && (size.diskGb ?? 0) < (current.diskGb ?? 0));
	if (smaller && !can.shrink) return `${account} only moves machines to bigger sizes`;
	if (smaller && can.growsDisk && (size.diskGb ?? 0) < (current.diskGb ?? 0)) {
		return `${row.name}'s disk is ${current.diskGb} GB, and a disk can't shrink`;
	}
	return null;
}

/**
 * The sizes a node's machine could move to on its provider, priced, each
 * with why not when it can't. For install admins, as resizing is.
 */
export async function sizes(ctx: Ctx, id: string): Promise<NodeSizes> {
	requireInstallAdmin(ctx, 'resize nodes');
	const row = requireNode(ctx, id);
	const target = await machineToResize(ctx, row);
	const offers = (await target.offers()).map((o) => ({
		...o,
		includedEgressGb: o.includedEgressGb ?? null
	}));
	const current = offers.find((o) => o.id === row.offer) ?? null;
	return {
		current,
		sizes: offers.map((o) => ({
			...o,
			refused: sizeRefused(row, current, o, target.capability, target.account.name)
		})),
		addressMayChange: target.capability.addressMayChange,
		growsDisk: target.capability.growsDisk,
		shrink: target.capability.shrink
	};
}

/**
 * Moves the machine behind a node to another of its region's sizes, through
 * the provider that created it: for a node that keeps running out of
 * memory, say. The machine is stopped while its size changes, so its
 * services are down for a few minutes, then come back by themselves. The
 * node's size, and so its price, changes once the provider has done it; it
 * shows "Changing size…" until its agent says hello again.
 */
export async function resize(ctx: Ctx, id: string, input: ResizeNode) {
	requireInstallAdmin(ctx, 'resize nodes');
	const parsed = ResizeNodeSchema.parse(input);
	const row = requireNode(ctx, id);
	refuseWhileBusy(row);
	const target = await machineToResize(ctx, row);
	const offers = await target.offers();
	const size = offers.find((o) => o.id === parsed.offer);
	if (!size) {
		throw new AppError(
			'validation_failed',
			`There is no size ${parsed.offer} in ${row.region} on ${target.account.name}`
		);
	}
	const current = offers.find((o) => o.id === row.offer) ?? null;
	const refused = sizeRefused(row, current, size, target.capability, target.account.name);
	if (refused) throw new AppError('validation_failed', refused);
	startMachineAction(
		ctx,
		row,
		{ kind: 'resize', offer: size.id },
		() => target.resize(size.id),
		() => {
			ctx.db.update(node).set({ offer: size.id, offerGpu: null }).where(eq(node.id, id)).run();
			console.log(`[nodes] ${row.name} is now ${size.name} on ${target.account.name}`);
		}
	);
	return list(ctx).find((n) => n.id === id)!;
}

/**
 * Asks a node's agent to update itself: it pulls its image again and, if
 * there's a newer one, restarts on it, keeping its identity, volume and
 * settings. Asking while an update is under way changes nothing.
 */
export function updateAgent(ctx: Ctx, id: string) {
	requireInstallAdmin(ctx, 'update agents');
	const row = requireNode(ctx, id);
	if (!row.info?.features?.includes('self-update')) {
		throw new AppError(
			'conflict',
			`${row.name}'s agent can't update itself: it's from before that was possible, or it doesn't run in a container. Update it once on the machine with install.sh --update.`
		);
	}
	if (nodeStatus(row) === 'offline') {
		throw new AppError('conflict', `${row.name} is offline, so its agent can't be updated now`);
	}
	const current = agentUpdateState(row.agentUpdate);
	if (!current || current.finishedAt) {
		ctx.db
			.update(node)
			.set({
				agentUpdate: {
					id: `aup_${ulid().toLowerCase()}`,
					state: 'requested',
					detail: null,
					error: null,
					requestedBy: ctx.userId,
					requestedAt: new Date().toISOString(),
					finishedAt: null
				}
			})
			.where(eq(node.id, id))
			.run();
		notifyNodes();
	}
	return list(ctx).find((n) => n.id === id)!;
}

/**
 * Cordons a node and moves its stateless deployments elsewhere. Each move is
 * an ordinary redeploy, so the old containers keep serving until the new ones
 * are healthy. Services with a volume stay, since their data is on this node.
 */
export function drain(ctx: Ctx, id: string): DrainResult {
	requireInstallAdmin(ctx, 'drain nodes');
	return drainNode(ctx, requireNode(ctx, id));
}

/**
 * `drain` without the permission check, for node pools. `createdBy` is who
 * the moves are recorded as: nobody, when Tramline moves work by itself.
 */
export function drainNode(
	ctx: Ctx,
	target: typeof node.$inferSelect,
	createdBy: string | null = ctx.userId
): DrainResult {
	const id = target.id;
	return ctx.db.transaction((tx) => {
		tx.update(node).set({ cordoned: true, draining: true }).where(eq(node.id, id)).run();
		const here = tx
			.select({ deployment, service: service.name })
			.from(deployment)
			.innerJoin(service, eq(service.id, deployment.serviceId))
			.where(and(onNode(id), inArray(deployment.status, [...LIVE])))
			.all();
		const kept: DrainResult['kept'] = [];
		let moved = 0;
		for (const { deployment: dep, service: name } of here) {
			if (dep.config.volume?.mountPath) {
				kept.push({ deploymentId: dep.id, service: name });
				continue;
			}
			// a pinned service can only move if its pin changes
			if (dep.config.deploy.node === id) {
				kept.push({ deploymentId: dep.id, service: name });
				continue;
			}
			copyDeployment(tx, dep, {
				createdBy,
				dataDir: ctx.settings.dataDir,
				log: target.reclaimedAt
					? `Moving off ${target.name}: its provider took the spot machine back`
					: `Moving off ${target.name}, which is draining`,
				// a built image only exists on the node that built it
				rebuild: true
			});
			moved++;
		}
		notifyNodes();
		return { moved, kept };
	});
}

/**
 * Forgets a node and revokes its token. It must have nothing placed on it.
 * A machine an adapter created is destroyed first; if that fails, the node stays.
 */
export async function remove(ctx: Ctx, id: string) {
	requireInstallAdmin(ctx, 'remove nodes');
	await removeNode(ctx, requireNode(ctx, id));
}

/** `remove` without the permission check: node pools remove their idle machines. */
export async function removeNode(ctx: Ctx, row: typeof node.$inferSelect) {
	const id = row.id;
	if (row.name === 'local') {
		throw new AppError(
			'conflict',
			'The local node runs next to Tramline and comes back on restart. Cordon it instead.'
		);
	}
	if (isLeaving(id)) throw new AppError('conflict', `${row.name} is already being removed`);
	const arriving = ctx.db
		.select({ service: serviceMove.serviceName })
		.from(serviceMove)
		.where(and(eq(serviceMove.toNodeId, id), inArray(serviceMove.status, ['copying', 'switching'])))
		.all();
	if (arriving.length) {
		throw new AppError(
			'conflict',
			`${arriving.map((m) => m.service).join(', ')} ${arriving.length === 1 ? 'is' : 'are'} moving to ${row.name}. Wait for that to finish first.`
		);
	}
	const placed = ctx.db
		.select({ id: deployment.id })
		.from(deployment)
		.where(and(onNode(id), inArray(deployment.status, [...LIVE, 'queued'])))
		.all();
	if (placed.length) {
		throw new AppError(
			'conflict',
			`${row.name} still runs ${placed.length} deployment${placed.length === 1 ? '' : 's'}. Drain it first.`
		);
	}
	const data = ctx.db
		.select({ service: service.name })
		.from(volume)
		.innerJoin(service, eq(service.id, volume.serviceId))
		.where(eq(volume.nodeId, id))
		.all();
	if (data.length) {
		throw new AppError(
			'conflict',
			`${row.name} holds the data of ${data.map((d) => d.service).join(', ')}. Delete those services or restore them elsewhere first.`
		);
	}
	// destroying the machine can take minutes, and it was only empty a moment ago
	await whileLeaving(id, async () => {
		await destroyMachine(ctx, row);
		ctx.db.transaction((tx) => {
			// finished deployments keep their history; the column predates ON DELETE SET NULL
			tx.update(deployment).set({ nodeId: null }).where(eq(deployment.nodeId, id)).run();
			tx.delete(node).where(eq(node.id, id)).run();
		});
	});
	notifyNodes();
}
