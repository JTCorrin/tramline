import {
	mergeConfig,
	DEFAULT_SERVICE_CONFIG,
	type DesiredTransfer,
	type DrainResult,
	type Move,
	type MovePlan,
	type MovePlanItem,
	type MoveServices,
	type ServiceConfig,
	type TransferReport
} from '@tramline/contracts';
import { and, asc, desc, eq, gte, inArray, isNotNull, ne, or } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { AppError, notFound } from '../api/errors';
import type { Secrets } from '../crypto';
import type { Db, DbOrTx } from '../db/client';
import {
	backup,
	deployment,
	environment,
	node,
	nodeMetric,
	nodePool,
	project,
	service,
	serviceInstance,
	serviceMove,
	volume
} from '../db/schema';
import { newId } from '../ids';
import { notifyNodes } from '../nodes/bus';
import { nodeGpus } from '../nodes/gpus';
import { systemLog } from '../nodes/logs';
import { meshMembers, routes } from '../nodes/mesh';
import { containerName } from '../nodes/names';
import { isLeaving, mayUseSpot, onNode, replicaRequest, reservedOn } from '../nodes/placement';
import { isOnline, type NodeRow } from '../nodes/registry';
import { servesEnvironment } from '../nodes/reconciler/schedule';
import { volumeName } from '../nodes/volumes';
import { requireInstallAdmin } from './admins';
import type { Ctx } from './context';
import { hasActiveJob } from './backups/records';
import { copyDeployment } from './deployments';
import { forwardedFrom, publicPorts, takenPorts } from './public-ports';
import { drain } from './nodes';
import { appliedConfig, getStaged, saveStaged } from './staging';

/**
 * Moving services from one node to another.
 *
 * A service without data gets a new deployment pinned to the target node,
 * which starts before the old one stops, so it's never down. A service with
 * a volume is copied first: the source node stops it, and the two agents
 * copy the volume straight over the mesh (see the agent's transfer.ts), so
 * the bytes never pass through Tramline. Once both ends report the same
 * hash, the volume's home becomes the target node and a new deployment
 * starts there.
 *
 *   copying ─▶ switching ─▶ succeeded
 *      ╰──────────┴──────▶ failed (it runs where it was, as before)
 *
 * The source's copy of the data is kept for a day after a move succeeds,
 * then deleted; a failed move's partial copy on the target is deleted
 * straight away.
 */

/** Ports the copies cross the mesh on: below the services' (20000+), above the registry's. */
export const TRANSFER_PORTS = { first: 19_600, count: 100 } as const;
/** A copy that hasn't moved for this long is given up. */
export const STALL_MS = 15 * 60_000;
/** A new deployment that isn't up on the target by then is given up, and the service goes back. */
export const SWITCH_TIMEOUT_MS = 30 * 60_000;
/** How long the source node keeps its copy of the data after a move. */
export const KEEP_OLD_COPY_MS = 24 * 3600_000;
/** What the downtime estimate assumes a copy manages. */
const COPY_BYTES_PER_SECOND = 30 * 1024 * 1024;
/** Stopping and starting a service with data, on top of the copy. */
const RESTART_SECONDS = 30;

const ACTIVE = ['copying', 'switching'] as const;
const LIVE = ['building', 'deploying', 'active', 'crashed'] as const;

type MoveRow = typeof serviceMove.$inferSelect;
type DeploymentRow = typeof deployment.$inferSelect;

/** The helper's name on the receiving node's mesh network (the agent names it the same). */
export const transferAlias = (moveId: string) => `${moveId}.transfer.mesh.tramline.internal`;

const requireNode = (db: DbOrTx, id: string) => {
	const row = db.select().from(node).where(eq(node.id, id)).get();
	if (!row) throw notFound('Node');
	return row;
};

/** The node's free disk as its agent last measured it, from the newest minute of metrics. */
function freeDiskBytes(db: DbOrTx, nodeId: string) {
	const row = db
		.select({ used: nodeMetric.diskUsed, total: nodeMetric.diskTotal })
		.from(nodeMetric)
		.where(and(eq(nodeMetric.nodeId, nodeId), eq(nodeMetric.step, 60)))
		.orderBy(desc(nodeMetric.bucket))
		.limit(1)
		.get();
	return row?.used != null && row.total ? (row.total - row.used) * 1024 * 1024 : null;
}

/** Each service instance's newest live deployment on the node. */
function servicesOn(db: DbOrTx, nodeId: string) {
	const rows = db
		.select({
			deployment,
			service: service.name,
			environment: environment.name,
			project: project.name
		})
		.from(deployment)
		.innerJoin(service, eq(service.id, deployment.serviceId))
		.innerJoin(environment, eq(environment.id, deployment.environmentId))
		.innerJoin(project, eq(project.id, service.projectId))
		.where(and(onNode(nodeId), inArray(deployment.status, [...LIVE])))
		.orderBy(desc(deployment.createdAt), desc(deployment.id))
		.all();
	const newest = new Map<string, (typeof rows)[number]>();
	for (const row of rows) {
		const key = `${row.deployment.serviceId}:${row.deployment.environmentId}`;
		if (!newest.has(key)) newest.set(key, row);
	}
	return [...newest.values()];
}

const activeMove = (db: DbOrTx, serviceId: string, environmentId: string) =>
	db
		.select()
		.from(serviceMove)
		.where(
			and(
				eq(serviceMove.serviceId, serviceId),
				eq(serviceMove.environmentId, environmentId),
				inArray(serviceMove.status, [...ACTIVE])
			)
		)
		.get();

/** The newest succeeded backup's size: the best guess at the data's size before a copy measures it. */
function lastBackupSize(db: DbOrTx, volumeId: string) {
	return (
		db
			.select({ size: backup.size })
			.from(backup)
			.where(
				and(eq(backup.volumeId, volumeId), eq(backup.status, 'succeeded'), isNotNull(backup.size))
			)
			.orderBy(desc(backup.createdAt))
			.limit(1)
			.get()?.size ?? null
	);
}

function freePort(db: DbOrTx, taken: Set<number>) {
	const used = new Set(
		db
			.select({ port: serviceMove.port })
			.from(serviceMove)
			.where(and(eq(serviceMove.status, 'copying'), isNotNull(serviceMove.port)))
			.all()
			.map((r) => r.port!)
	);
	for (let i = 0; i < TRANSFER_PORTS.count; i++) {
		const port = TRANSFER_PORTS.first + i;
		if (!used.has(port) && !taken.has(port)) return port;
	}
	return null;
}

/**
 * What moving services from `fromId` to `input.to` would involve, and (unless
 * it's a dry run, or something stands in the way) starts the moves.
 */
export function moveServices(ctx: Ctx, fromId: string, input: MoveServices): MovePlan {
	requireInstallAdmin(ctx, 'move services between nodes');
	return ctx.db.transaction((tx) => {
		const from = requireNode(tx, fromId);
		const to = requireNode(tx, input.to);
		const plan = planFor(tx, ctx.settings, from, to, input.services ?? null);
		if (input.dryRun || plan.problems.length || plan.services.some((s) => s.problems.length)) {
			return plan;
		}
		const moves = startMoves(ctx, tx, from, to, plan.services);
		notifyNodes();
		return { ...plan, moves: moves.map((m) => toDto(m)) };
	});
}

/**
 * Drains a node, and moves what draining leaves behind (services with data,
 * and those pinned to it) to `to`.
 */
export function drainTo(ctx: Ctx, nodeId: string, to: string): DrainResult {
	requireInstallAdmin(ctx, 'drain nodes');
	const result = drain(ctx, nodeId);
	if (!result.kept.length) return { ...result, moves: [], problems: [] };
	const kept = new Set(result.kept.map((k) => k.deploymentId));
	const services = servicesOn(ctx.db, nodeId)
		.filter((s) => kept.has(s.deployment.id))
		.map((s) => ({ serviceId: s.deployment.serviceId, environmentId: s.deployment.environmentId }));
	if (!services.length) return { ...result, moves: [], problems: [] };
	const plan = moveServices(ctx, nodeId, { to, services });
	return {
		...result,
		moves: plan.moves,
		problems: [
			...plan.problems,
			...plan.services.flatMap((s) => s.problems.map((p) => `${s.service}: ${p}`))
		]
	};
}

function planFor(
	db: DbOrTx,
	settings: Ctx['settings'],
	from: NodeRow,
	to: NodeRow,
	picked: { serviceId: string; environmentId: string }[] | null
): MovePlan {
	const problems: string[] = [];
	const here = servicesOn(db, from.id);
	const chosen = picked
		? picked.map((p) => {
				const found = here.find(
					(h) =>
						h.deployment.serviceId === p.serviceId && h.deployment.environmentId === p.environmentId
				);
				if (!found) {
					throw new AppError('validation_failed', `That service doesn't run on ${from.name}`);
				}
				return found;
			})
		: here;
	if (from.id === to.id) problems.push('Choose another node to move to');
	if (!isOnline(to)) problems.push(`${to.name} is offline`);
	if (isLeaving(to.id)) problems.push(`${to.name} is being removed`);
	if (to.draining) problems.push(`${to.name} is draining`);
	if (!chosen.length) problems.push(`Nothing runs on ${from.name}`);

	const pools = new Map(
		db
			.select({
				id: nodePool.id,
				forEnvironment: nodePool.forEnvironment,
				environmentId: nodePool.environmentId
			})
			.from(nodePool)
			.all()
			.map((p) => [p.id, p])
	);
	const members = meshMembers(db);
	const fromMember = members.find((m) => m.id === from.id);
	const toMember = members.find((m) => m.id === to.id);
	const meshProblem = !fromMember
		? `${from.name} isn't in the mesh, so its data can't be copied`
		: !toMember
			? `${to.name} isn't in the mesh, so data can't be copied to it`
			: routes(members, fromMember).unreachable.some((m) => m.id === to.id)
				? `${from.name} can't reach ${to.name} over the mesh: give one of them a public endpoint`
				: null;
	const targetGpus = nodeGpus(to).length;
	const taken = new Set<number>();

	const services: MovePlanItem[] = chosen.map(({ deployment: dep, ...names }) => {
		const vol = dep.config.volume?.mountPath
			? db
					.select()
					.from(volume)
					.where(
						and(eq(volume.serviceId, dep.serviceId), eq(volume.environmentId, dep.environmentId))
					)
					.get()
			: undefined;
		const data = !!vol;
		const itemProblems: string[] = [];
		if (activeMove(db, dep.serviceId, dep.environmentId)) itemProblems.push('Already moving');
		if (data && vol.nodeId && vol.nodeId !== from.id) {
			itemProblems.push("Its data isn't on this node");
		}
		if (data && meshProblem) itemProblems.push(meshProblem);
		if (data && hasActiveJob(db, vol.id)) {
			itemProblems.push('A backup or restore of its data is running; move it once that finishes');
		}
		if (data && to.spot)
			itemProblems.push(`${to.name} is a spot machine, and data stays off those`);
		if (!data && to.spot && !mayUseSpot(dep.config)) {
			itemProblems.push(`${to.name} is a spot machine, which it doesn't allow`);
		}
		if (!servesEnvironment(to, dep.environmentId, pools)) {
			itemProblems.push(`${to.name} belongs to another environment's pool`);
		}
		const ports = publicPorts(dep.config);
		// ports that open on another machine stay there, wherever the service runs
		const forwarded = forwardedFrom(dep.config, to.id);
		if (!forwarded) {
			itemProblems.push(...takenPorts(db, settings, to.id, dep, ports));
			if (ports.some((p) => p.proxyProtocol)) {
				itemProblems.push(
					`Its ports open on ${to.name} already and are passed on with client addresses, which it wouldn't get there`
				);
			}
		}
		if (ports.length && !forwarded && !to.info?.features?.includes('public-ports')) {
			itemProblems.push(`${to.name}'s agent can't open public ports: update it`);
		}
		if (dep.config.networking.certificate && !to.info?.features?.includes('certificates')) {
			itemProblems.push(`${to.name}'s agent can't give services a certificate: update it`);
		}
		const gpus = dep.config.deploy.gpus?.count ?? 0;
		if (gpus && gpus * dep.config.deploy.replicas > targetGpus) {
			itemProblems.push(`It needs ${gpus} GPU${gpus === 1 ? '' : 's'} per replica`);
		}
		if (data) {
			const port = freePort(db, taken);
			if (port === null)
				itemProblems.push('Too many moves are copying data; wait for some to finish');
			else taken.add(port);
		}
		const bytes = vol ? lastBackupSize(db, vol.id) : null;
		const one = replicaRequest(dep.config);
		return {
			serviceId: dep.serviceId,
			environmentId: dep.environmentId,
			service: names.service,
			environment: names.environment,
			project: names.project,
			kind: data ? 'data' : 'stateless',
			bytes,
			downtimeSeconds: !data
				? 0
				: bytes === null
					? null
					: Math.round(bytes / COPY_BYTES_PER_SECOND) + RESTART_SECONDS,
			memoryMb: one.memoryMb * dep.config.deploy.replicas,
			cpus: one.cpus * dep.config.deploy.replicas,
			problems: itemProblems
		} satisfies MovePlanItem;
	});

	// room on the target, for what it reserves by its requests
	if (to.info?.memoryMb || to.info?.cpus) {
		const placed = db
			.select()
			.from(deployment)
			.where(and(onNode(to.id), inArray(deployment.status, [...LIVE])))
			.all();
		const used = placed.reduce(
			(sum, d) => {
				const r = reservedOn(d, to.id);
				return { memoryMb: sum.memoryMb + r.memoryMb, cpus: sum.cpus + r.cpus };
			},
			{ memoryMb: 0, cpus: 0 }
		);
		const memory = services.reduce((sum, s) => sum + s.memoryMb, 0);
		const cpus = services.reduce((sum, s) => sum + s.cpus, 0);
		if (to.info.memoryMb && memory > to.info.memoryMb - used.memoryMb) {
			problems.push(
				`${to.name} has ${Math.max(0, Math.round(to.info.memoryMb - used.memoryMb))} MB of memory free, and these reserve ${memory} MB`
			);
		}
		if (to.info.cpus && cpus > to.info.cpus - used.cpus + 1e-9) {
			problems.push(
				`${to.name} has ${Math.max(0, Math.round((to.info.cpus - used.cpus) * 100) / 100)} CPUs free, and these reserve ${cpus}`
			);
		}
	}
	const bytes = services.reduce((sum, s) => sum + (s.bytes ?? 0), 0);
	const disk = freeDiskBytes(db, to.id);
	if (bytes && disk !== null && bytes > disk) {
		problems.push(
			`${to.name} has ${Math.floor(disk / 1e9)} GB of disk free, and the data is about ${Math.ceil(bytes / 1e9)} GB`
		);
	}
	return {
		from: { id: from.id, name: from.name },
		to: { id: to.id, name: to.name },
		services,
		problems,
		moves: []
	};
}

/** The pin a service's applied config has, in an environment. */
const currentPin = (db: DbOrTx, serviceId: string, environmentId: string) =>
	appliedConfig(db, serviceId, environmentId)?.deploy.node ?? null;

/** Pins the service to a node in its applied config, and drops a staged pin that would undo it. */
function setPin(db: DbOrTx, serviceId: string, environmentId: string, nodeId: string | null) {
	const row = db
		.select({ config: serviceInstance.config })
		.from(serviceInstance)
		.where(
			and(
				eq(serviceInstance.serviceId, serviceId),
				eq(serviceInstance.environmentId, environmentId)
			)
		)
		.get();
	if (row?.config) {
		const config: ServiceConfig = mergeConfig(DEFAULT_SERVICE_CONFIG, row.config);
		db.update(serviceInstance)
			.set({ config: { ...config, deploy: { ...config.deploy, node: nodeId } } })
			.where(
				and(
					eq(serviceInstance.serviceId, serviceId),
					eq(serviceInstance.environmentId, environmentId)
				)
			)
			.run();
	}
	const staged = getStaged(db, environmentId, serviceId);
	if (staged.config?.deploy && 'node' in staged.config.deploy) {
		const deploy = { ...staged.config.deploy };
		delete deploy.node;
		saveStaged(db, environmentId, serviceId, {
			...staged,
			config: { ...staged.config, deploy }
		});
	}
}

/** A new deployment like `source`, pinned to `nodeId`. */
function deployOn(
	ctx: { settings: Ctx['settings'] },
	db: DbOrTx,
	source: DeploymentRow,
	nodeId: string | null,
	createdBy: string | null,
	log: string
) {
	const row = copyDeployment(db, source, { createdBy, dataDir: ctx.settings.dataDir, log });
	const config = { ...row.config, deploy: { ...row.config.deploy, node: nodeId } };
	db.update(deployment).set({ config }).where(eq(deployment.id, row.id)).run();
	return { ...row, config };
}

function startMoves(
	ctx: Ctx,
	db: DbOrTx,
	from: NodeRow,
	to: NodeRow,
	items: MovePlanItem[]
): MoveRow[] {
	const here = servicesOn(db, from.id);
	const taken = new Set<number>();
	return items.map((item) => {
		const source = here.find(
			(h) =>
				h.deployment.serviceId === item.serviceId &&
				h.deployment.environmentId === item.environmentId
		)!.deployment;
		const previousPin = currentPin(db, item.serviceId, item.environmentId);
		const base = {
			id: newId('move'),
			serviceId: item.serviceId,
			environmentId: item.environmentId,
			serviceName: item.service,
			environmentName: item.environment,
			fromNodeId: from.id,
			toNodeId: to.id,
			fromNodeName: from.name,
			toNodeName: to.name,
			kind: item.kind,
			previousPin,
			sourceDeploymentId: source.id,
			createdBy: ctx.userId
		};
		if (item.kind === 'stateless') {
			// it starts on the target before the old deployment stops
			setPin(db, item.serviceId, item.environmentId, to.id);
			const next = deployOn(
				ctx,
				db,
				source,
				to.id,
				ctx.userId,
				`Moving from ${from.name} to ${to.name}`
			);
			return db
				.insert(serviceMove)
				.values({ ...base, status: 'switching', deploymentId: next.id, progressAt: new Date() })
				.returning()
				.get();
		}
		const vol = db
			.select()
			.from(volume)
			.where(
				and(eq(volume.serviceId, item.serviceId), eq(volume.environmentId, item.environmentId))
			)
			.get()!;
		const port = freePort(db, taken)!;
		taken.add(port);
		systemLog(
			ctx.settings.dataDir,
			source.id,
			`Moving to ${to.name}: stopping to copy its data there`
		);
		return db
			.insert(serviceMove)
			.values({
				...base,
				status: 'copying',
				volumeId: vol.id,
				volumeName: volumeName(vol.id),
				port,
				token: ctx.secrets.encrypt(randomBytes(32).toString('hex')),
				totalBytes: item.bytes,
				progressAt: new Date()
			})
			.returning()
			.get();
	});
}

/** Moves to and from a node, newest first. */
export function listMoves(ctx: Ctx, nodeId: string): Move[] {
	requireInstallAdmin(ctx, 'see moves between nodes');
	requireNode(ctx.db, nodeId);
	return ctx.db
		.select()
		.from(serviceMove)
		.where(or(eq(serviceMove.fromNodeId, nodeId), eq(serviceMove.toNodeId, nodeId)))
		.orderBy(desc(serviceMove.createdAt), desc(serviceMove.id))
		.limit(50)
		.all()
		.map(toDto);
}

export function toDto(row: MoveRow): Move {
	return {
		id: row.id,
		serviceId: row.serviceId ?? '',
		environmentId: row.environmentId ?? '',
		service: row.serviceName,
		environment: row.environmentName,
		kind: row.kind,
		from: { id: row.fromNodeId, name: row.fromNodeName },
		to: { id: row.toNodeId, name: row.toNodeName },
		status: row.status,
		bytes: Math.min(row.sentBytes, row.receivedBytes || row.sentBytes),
		total: row.totalBytes,
		deploymentId: row.deploymentId,
		oldCopyUntil:
			row.oldCopy === 'kept' && row.oldCopyUntil ? row.oldCopyUntil.toISOString() : null,
		error: row.error,
		createdAt: row.createdAt.toISOString(),
		finishedAt: row.finishedAt?.toISOString() ?? null
	};
}

// --- what nodes are asked to do --------------------------------------------

const copying = (db: DbOrTx) =>
	db.select().from(serviceMove).where(eq(serviceMove.status, 'copying')).all();

/** The node's part in copies under way: sending its data, or receiving another's. */
export function transferJobs(db: DbOrTx, secrets: Secrets, nodeId: string): DesiredTransfer[] {
	return copying(db)
		.filter((m) => m.port && m.token && m.volumeName)
		.flatMap((m): DesiredTransfer[] => {
			const base = {
				id: m.id,
				volume: m.volumeName!,
				port: m.port!,
				token: secrets.decrypt(m.token!)
			};
			if (m.toNodeId === nodeId) return [{ ...base, role: 'receive', stop: [] }];
			if (m.fromNodeId !== nodeId) return [];
			// everything of the service's on this node, so nothing writes to the volume meanwhile
			const stop = db
				.select()
				.from(deployment)
				.where(
					and(
						eq(deployment.serviceId, m.serviceId!),
						eq(deployment.environmentId, m.environmentId!),
						inArray(deployment.status, [...LIVE])
					)
				)
				.all()
				.flatMap((d) =>
					Array.from({ length: d.config.deploy.replicas }, (_, i) => i)
						.filter((i) => (d.replicaNodes?.[i] ?? d.nodeId) === nodeId)
						.map((i) => containerName(d.id, i))
				)
				.sort();
			return [{ ...base, role: 'send', stop }];
		})
		.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Services whose data has just moved off this node: none of their
 * deployments may run here while the new one starts on the target, even if
 * the agent restarts, since the data here is no longer theirs to change.
 */
export function movingAway(db: DbOrTx, nodeId: string) {
	return new Set(
		db
			.select({ serviceId: serviceMove.serviceId, environmentId: serviceMove.environmentId })
			.from(serviceMove)
			.where(
				and(
					eq(serviceMove.fromNodeId, nodeId),
					eq(serviceMove.kind, 'data'),
					eq(serviceMove.status, 'switching')
				)
			)
			.all()
			.map((m) => `${m.serviceId}:${m.environmentId}`)
	);
}

/** The mesh ports copies cross: a forward to the helper on the receiving node, and to it from the sender. */
export function transferRoutes(db: DbOrTx, nodeId: string) {
	return copying(db)
		.filter((m) => m.port && (m.fromNodeId === nodeId || m.toNodeId === nodeId))
		.map((m) =>
			m.toNodeId === nodeId
				? ({ role: 'receive', port: m.port!, alias: transferAlias(m.id) } as const)
				: ({ role: 'send', port: m.port!, peer: m.toNodeId! } as const)
		)
		.sort((a, b) => a.port - b.port);
}

/**
 * Copies of moved data a node should delete: the source's, a day after a
 * move, and the target's partial one after a failed move. Never the copy a
 * service now uses, nor one a move is copying into.
 */
export function staleCopies(db: DbOrTx, nodeId: string): string[] {
	const rows = db
		.select()
		.from(serviceMove)
		.where(
			or(
				and(eq(serviceMove.fromNodeId, nodeId), eq(serviceMove.oldCopy, 'remove')),
				and(eq(serviceMove.toNodeId, nodeId), eq(serviceMove.partialCopy, 'remove'))
			)
		)
		.all()
		.filter((m) => m.volumeName);
	if (!rows.length) return [];
	const inUse = new Set(
		db
			.select({ id: volume.id })
			.from(volume)
			.where(eq(volume.nodeId, nodeId))
			.all()
			.map((v) => volumeName(v.id))
	);
	for (const m of copying(db)) if (m.toNodeId === nodeId && m.volumeName) inUse.add(m.volumeName);
	return [...new Set(rows.map((m) => m.volumeName!))].filter((name) => !inUse.has(name)).sort();
}

/** Once a node no longer has a copy it was asked to delete, it's gone. */
export function recordCopiesGone(db: DbOrTx, nodeId: string, present: string[]) {
	const have = new Set(present);
	for (const m of db
		.select()
		.from(serviceMove)
		.where(
			or(
				and(eq(serviceMove.fromNodeId, nodeId), eq(serviceMove.oldCopy, 'remove')),
				and(eq(serviceMove.toNodeId, nodeId), eq(serviceMove.partialCopy, 'remove'))
			)
		)
		.all()) {
		if (m.volumeName && have.has(m.volumeName)) continue;
		db.update(serviceMove)
			.set(
				m.fromNodeId === nodeId && m.oldCopy === 'remove'
					? { oldCopy: 'removed' }
					: { partialCopy: 'removed' }
			)
			.where(eq(serviceMove.id, m.id))
			.run();
	}
}

/**
 * What an agent said about the copies it's part of. Only the end it plays
 * counts. The reconciler, which runs straight after, acts on it.
 */
export function recordTransferReports(
	db: DbOrTx,
	nodeId: string,
	reports: (Pick<TransferReport, 'id' | 'role' | 'state'> & Partial<TransferReport>)[]
) {
	for (const sent of reports) {
		const r = { bytes: 0, total: null, sha256: null, error: null, ...sent };
		const m = db.select().from(serviceMove).where(eq(serviceMove.id, r.id)).get();
		if (!m || m.status !== 'copying' || m.error) continue;
		const sending = r.role === 'send' && m.fromNodeId === nodeId;
		const receiving = r.role === 'receive' && m.toNodeId === nodeId;
		if (!sending && !receiving) continue;
		if (r.state === 'failed') {
			const end = sending ? m.fromNodeName : m.toNodeName;
			db.update(serviceMove)
				.set({ error: `${end}: ${r.error ?? 'the copy failed'}` })
				.where(eq(serviceMove.id, m.id))
				.run();
			continue;
		}
		const bytes = sending ? m.sentBytes : m.receivedBytes;
		const sha = r.state === 'succeeded' ? r.sha256 : null;
		if (bytes === r.bytes && (sending ? m.sentSha256 : m.receivedSha256) === sha) continue;
		db.update(serviceMove)
			.set({
				...(sending
					? { sentBytes: r.bytes, sentSha256: sha }
					: { receivedBytes: r.bytes, receivedSha256: sha }),
				...(sending && r.total !== null ? { totalBytes: r.total } : {}),
				progressAt: new Date()
			})
			.where(eq(serviceMove.id, m.id))
			.run();
	}
}

/** Moves moves along: called by the reconciler, and when agents report. */
export function advanceMoves(db: Db, settings: Ctx['settings'], now = Date.now()) {
	const rows = db
		.select()
		.from(serviceMove)
		.where(or(inArray(serviceMove.status, [...ACTIVE]), eq(serviceMove.oldCopy, 'kept')))
		.all();
	let changed = false;
	for (const row of rows) changed = advance(db, settings, row, now) || changed;
	if (changed) notifyNodes();
}

function advance(db: DbOrTx, settings: Ctx['settings'], m: MoveRow, now: number): boolean {
	if (m.status === 'succeeded') {
		if (m.oldCopy === 'kept' && m.oldCopyUntil && m.oldCopyUntil.getTime() <= now) {
			db.update(serviceMove).set({ oldCopy: 'remove' }).where(eq(serviceMove.id, m.id)).run();
			return true;
		}
		return false;
	}
	if (!m.serviceId || !m.environmentId) {
		fail(db, settings, m, 'The service was deleted');
		return true;
	}
	if (m.status === 'copying') {
		if (m.error) {
			fail(db, settings, m, m.error);
			return true;
		}
		if (!m.toNodeId || !m.fromNodeId) {
			fail(db, settings, m, 'A node was removed');
			return true;
		}
		if (m.sentSha256 && m.receivedSha256) {
			if (m.sentSha256 !== m.receivedSha256 || m.sentBytes !== m.receivedBytes) {
				fail(db, settings, m, "The copy doesn't match what was sent");
			} else switchOver(db, settings, m);
			return true;
		}
		const since = (m.progressAt ?? m.createdAt).getTime();
		if (now - since > STALL_MS) {
			fail(db, settings, m, `The copy made no progress for ${STALL_MS / 60_000} minutes`);
			return true;
		}
		return false;
	}
	// switching: the new deployment has to come up on the target
	const next = m.deploymentId
		? db.select().from(deployment).where(eq(deployment.id, m.deploymentId)).get()
		: undefined;
	// someone deployed the service meanwhile, and that took over: it's what has to come up now.
	// Going back to the source would undo it, and lose what it has written on the target
	if (next && (next.status === 'failed' || next.status === 'removed')) {
		const newer = newestAfter(db, next);
		if (newer) {
			const following = { deploymentId: newer.id, progressAt: new Date(now) };
			db.update(serviceMove).set(following).where(eq(serviceMove.id, m.id)).run();
			advance(db, settings, { ...m, ...following }, now);
			return true;
		}
	}
	if (next && (next.status === 'active' || next.status === 'crashed')) {
		db.update(serviceMove)
			.set({
				status: 'succeeded',
				finishedAt: new Date(now),
				...(m.kind === 'data'
					? { oldCopy: 'kept', oldCopyUntil: new Date(now + KEEP_OLD_COPY_MS) }
					: {})
			})
			.where(eq(serviceMove.id, m.id))
			.run();
		return true;
	}
	if (!next || next.status === 'failed' || next.status === 'removed') {
		fail(
			db,
			settings,
			m,
			`It didn't start on ${m.toNodeName}${next?.message ? `: ${next.message}` : ''}`
		);
		return true;
	}
	const waited = now - (m.progressAt ?? m.createdAt).getTime();
	// a build has a time limit of its own, and says so if it fails
	if (next.status === 'building') {
		if (waited > 60_000) {
			db.update(serviceMove)
				.set({ progressAt: new Date(now) })
				.where(eq(serviceMove.id, m.id))
				.run();
		}
		return false;
	}
	if (waited > SWITCH_TIMEOUT_MS) {
		fail(
			db,
			settings,
			m,
			`It didn't start on ${m.toNodeName} in ${SWITCH_TIMEOUT_MS / 60_000} minutes`
		);
		return true;
	}
	return false;
}

/** The service's newest deployment since `dep` that runs or is on its way to. */
function newestAfter(db: DbOrTx, dep: DeploymentRow) {
	return db
		.select()
		.from(deployment)
		.where(
			and(
				eq(deployment.serviceId, dep.serviceId),
				eq(deployment.environmentId, dep.environmentId),
				ne(deployment.id, dep.id),
				gte(deployment.createdAt, dep.createdAt),
				inArray(deployment.status, ['queued', ...LIVE])
			)
		)
		.orderBy(desc(deployment.createdAt), desc(deployment.id))
		.get();
}

/** The data is on the target: its home moves there, and a new deployment starts there. */
function switchOver(db: DbOrTx, settings: Ctx['settings'], m: MoveRow) {
	const source = sourceOf(db, m);
	if (!source) {
		fail(db, settings, m, 'It has no deployment to start again');
		return;
	}
	db.update(volume).set({ nodeId: m.toNodeId }).where(eq(volume.id, m.volumeId!)).run();
	setPin(db, m.serviceId!, m.environmentId!, m.toNodeId);
	const next = deployOn(
		{ settings },
		db,
		source,
		m.toNodeId,
		m.createdBy,
		`Moved from ${m.fromNodeName} to ${m.toNodeName}: its data was copied (${m.sentBytes} bytes, checked)`
	);
	// deploys that waited for the copy go to the target too, and come after this one, which
	// only brings back what ran before; otherwise it would replace them
	const waiting = db
		.select()
		.from(deployment)
		.where(
			and(
				eq(deployment.serviceId, m.serviceId!),
				eq(deployment.environmentId, m.environmentId!),
				eq(deployment.status, 'queued'),
				ne(deployment.id, next.id)
			)
		)
		.orderBy(asc(deployment.createdAt))
		.all();
	for (const d of waiting) {
		const config = { ...d.config, deploy: { ...d.config.deploy, node: m.toNodeId } };
		db.update(deployment).set({ config }).where(eq(deployment.id, d.id)).run();
	}
	if (waiting[0]) {
		db.update(deployment)
			.set({ createdAt: new Date(waiting[0].createdAt.getTime() - 1) })
			.where(eq(deployment.id, next.id))
			.run();
	}
	db.update(serviceMove)
		.set({
			status: 'switching',
			deploymentId: next.id,
			port: null,
			token: null,
			progressAt: new Date()
		})
		.where(eq(serviceMove.id, m.id))
		.run();
}

/** The deployment a move copies: the one it started from, or the service's newest. */
function sourceOf(db: DbOrTx, m: MoveRow) {
	const started = m.sourceDeploymentId
		? db.select().from(deployment).where(eq(deployment.id, m.sourceDeploymentId)).get()
		: undefined;
	return (
		started ??
		db
			.select()
			.from(deployment)
			.where(
				and(eq(deployment.serviceId, m.serviceId!), eq(deployment.environmentId, m.environmentId!))
			)
			.orderBy(desc(deployment.createdAt), desc(deployment.id))
			.get()
	);
}

/**
 * Gives a move up and leaves the service as it was: while copying, the
 * source node is simply let go of it; once switched, its data's home and pin
 * go back, and it starts on the source node again from its untouched data.
 */
function fail(db: DbOrTx, settings: Ctx['settings'], m: MoveRow, error: string) {
	const switched = m.status === 'switching';
	if (switched && m.serviceId && m.environmentId) {
		if (m.kind === 'data' && m.volumeId && m.fromNodeId) {
			db.update(volume).set({ nodeId: m.fromNodeId }).where(eq(volume.id, m.volumeId)).run();
		}
		setPin(db, m.serviceId, m.environmentId, m.previousPin);
		const source = sourceOf(db, m);
		const back = m.kind === 'data' && source && m.fromNodeId;
		if (back) {
			deployOn(
				{ settings },
				db,
				source,
				m.previousPin,
				m.createdBy,
				`Back on ${m.fromNodeName}: the move to ${m.toNodeName} failed (${error})`
			);
		}
	}
	db.update(serviceMove)
		.set({
			status: 'failed',
			error,
			port: null,
			token: null,
			finishedAt: new Date(),
			...(m.kind === 'data' ? { partialCopy: 'remove' as const } : {})
		})
		.where(eq(serviceMove.id, m.id))
		.run();
	if (m.sourceDeploymentId && !switched) {
		systemLog(
			settings.dataDir,
			m.sourceDeploymentId,
			`The move to ${m.toNodeName} failed: ${error}`
		);
	}
}
