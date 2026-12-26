import type { AgentHello, AgentJoined, AgentReportInput } from '@tramline/contracts';
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DbOrTx } from '../db/client';
import { AppError } from '../api/errors';
import { hashToken } from '../crypto';
import {
	adapterAccount,
	build,
	container,
	deployment,
	joinToken,
	node,
	securityEvent
} from '../db/schema';
import type { AgentUpdate, NodeCapacity, UnconfirmedHello } from '../db/schema/nodes';
import { newId } from '../ids';
import { notifyNodes } from './bus';
import { runContainerName, runningRuns } from './cron';
import { containerName } from './names';
import { onNode, replicaNode } from './placement';
import { recordVolumes } from './volumes';
import { recordJobReports } from '../domain/backups';
import { recordCopiesGone, recordTransferReports } from '../domain/moves';
import { recordReport as recordControlPlaneUpdate } from '../updates';
import { recordBucketReports } from '../domain/buckets/lifecycle';

/** A node counts as online if its agent reported within this window. */
export const ONLINE_WINDOW_MS = 30_000;

export { hashToken };

export type NodeRow = typeof node.$inferSelect;

const newNodeToken = () => `tlnode_${randomBytes(32).toString('base64url')}`;

export function isOnline(row: NodeRow, now = Date.now()) {
	return Boolean(
		row.lastSeenAt &&
		now - row.lastSeenAt.getTime() < ONLINE_WINDOW_MS &&
		!row.error &&
		row.info?.docker
	);
}

export function nodeStatus(row: NodeRow, now = Date.now()) {
	if (!row.lastSeenAt || now - row.lastSeenAt.getTime() >= ONLINE_WINDOW_MS) return 'offline';
	return row.error || !row.info?.docker ? 'error' : 'online';
}

/**
 * Makes sure the install has its built-in `local` node, for the agent that
 * runs next to the control plane. Its token is written to
 * `<dataDir>/local-agent.token` (mode 600) for that agent to read.
 */
/** A new token for the local node, written where its agent reads it (which it does on a 401). */
export function rotateLocalToken(db: DbOrTx, dataDir: string, nodeId: string) {
	const token = newNodeToken();
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(path.join(dataDir, 'local-agent.token'), token + '\n', { mode: 0o600 });
	db.update(node)
		.set({ tokenHash: hashToken(token) })
		.where(eq(node.id, nodeId))
		.run();
	// a long-poll waiting with the old token ends
	notifyNodes();
}

/**
 * Revokes a node's token: from now on nothing it held is accepted, and the
 * machine has to enroll again (see `join` with a replacement token).
 */
export function revokeToken(db: DbOrTx, nodeId: string) {
	// the hash of a token nobody has
	db.update(node)
		.set({ tokenHash: hashToken(newNodeToken()) })
		.where(eq(node.id, nodeId))
		.run();
	notifyNodes();
}

export function ensureLocalNode(db: DbOrTx, dataDir: string) {
	const tokenFile = path.join(dataDir, 'local-agent.token');
	const existing = db.select().from(node).where(eq(node.name, 'local')).get();
	if (existing && existsSync(tokenFile)) {
		const token = readFileSync(tokenFile, 'utf8').trim();
		if (hashToken(token) === existing.tokenHash) return { node: existing, tokenFile };
	}

	const token = newNodeToken();
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(tokenFile, token + '\n', { mode: 0o600 });

	const row = existing
		? db
				.update(node)
				.set({ tokenHash: hashToken(token) })
				.where(eq(node.id, existing.id))
				.returning()
				.get()!
		: db
				.insert(node)
				.values({ id: newId('node'), name: 'local', tokenHash: hashToken(token), edge: true })
				.returning()
				.get();
	return { node: row, tokenFile };
}

/**
 * Enrolls a machine: a valid, unused join token becomes a node with its own
 * token, which only the agent ever sees. The join token can't be used again.
 */
export function join(db: DbOrTx, token: string, hello: AgentHello, now = new Date()): AgentJoined {
	return db.transaction((tx) => {
		const invite = tx
			.select()
			.from(joinToken)
			.where(
				and(
					eq(joinToken.tokenHash, hashToken(token)),
					isNull(joinToken.usedAt),
					gt(joinToken.expiresAt, now)
				)
			)
			.get();
		// one message for unknown, used and expired tokens alike
		if (!invite) throw new AppError('unauthenticated', 'This join token is invalid or has expired');
		if (invite.replaces) return rejoin(tx, invite, hello, now);
		if (tx.select({ id: node.id }).from(node).where(eq(node.name, invite.name)).get()) {
			throw new AppError('conflict', `There is already a node called ${invite.name}`);
		}
		const nodeToken = newNodeToken();
		const row = tx
			.insert(node)
			.values({
				id: newId('node'),
				name: invite.name,
				tokenHash: hashToken(nodeToken),
				cordoned: invite.cordoned,
				// a machine an adapter created stays linked to it, to be destroyed with the node
				...(invite.adapterAccountId
					? {
							adapter: accountAdapter(tx, invite.adapterAccountId),
							adapterAccountId: invite.adapterAccountId,
							providerNodeId: invite.providerNodeId,
							offerGpu: invite.offerGpu,
							region: invite.region,
							offer: invite.offer,
							spot: invite.spot,
							poolId: invite.poolId
						}
					: {})
			})
			.returning()
			.get();
		tx.update(joinToken)
			// its cloud-init seed held the token; nothing needs it now
			.set({ usedAt: now, nodeId: row.id, seedHash: null, seed: null })
			.where(eq(joinToken.id, invite.id))
			.run();
		recordHello(tx, row.id, hello);
		return { nodeId: row.id, name: row.name, token: nodeToken };
	});
}

/**
 * Enrolls a machine as an existing node again, with a new node token. An
 * admin asked for it, so what the machine says now is believed: its size,
 * and the WireGuard key its new agent made. The node keeps its name,
 * address in the mesh and workloads.
 */
function rejoin(
	tx: DbOrTx,
	invite: typeof joinToken.$inferSelect,
	hello: AgentHello,
	now: Date
): AgentJoined {
	const nodeToken = newNodeToken();
	const row = tx
		.update(node)
		.set({
			tokenHash: hashToken(nodeToken),
			capacity: null,
			unconfirmed: null,
			meshPublicKey: null
		})
		.where(eq(node.id, invite.replaces!))
		.returning()
		.get();
	// the node's removal took its replacement tokens with it, so this can't happen; still
	if (!row) throw new AppError('unauthenticated', 'This join token is invalid or has expired');
	tx.update(joinToken)
		.set({ usedAt: now, nodeId: row.id })
		.where(eq(joinToken.id, invite.id))
		.run();
	recordHello(tx, row.id, hello);
	return { nodeId: row.id, name: row.name, token: nodeToken };
}

const accountAdapter = (db: DbOrTx, id: string) =>
	db
		.select({ adapter: adapterAccount.adapter })
		.from(adapterAccount)
		.where(eq(adapterAccount.id, id))
		.get()?.adapter ?? 'manual';

export function authenticate(db: DbOrTx, token: string | null) {
	if (!token) return undefined;
	return db
		.select()
		.from(node)
		.where(eq(node.tokenHash, hashToken(token)))
		.get();
}

/** Whether the token `row` was authenticated with is still the node's. */
export function stillValid(db: DbOrTx, row: NodeRow) {
	return (
		db.select({ tokenHash: node.tokenHash }).from(node).where(eq(node.id, row.id)).get()
			?.tokenHash === row.tokenHash
	);
}

/** Memory a machine reports drifts a little between boots; this much more isn't news. */
const MEMORY_SLACK = 1.05;

const exceeds = (hello: AgentHello, capacity: NodeCapacity) =>
	hello.cpus > capacity.cpus ||
	hello.memoryMb > capacity.memoryMb * MEMORY_SLACK ||
	(hello.gpus?.length ?? 0) > capacity.gpus;

const capacityOf = (hello: Pick<AgentHello, 'cpus' | 'memoryMb' | 'gpus'>): NodeCapacity => ({
	cpus: hello.cpus,
	memoryMb: hello.memoryMb,
	gpus: hello.gpus?.length ?? 0
});

/**
 * Records what an agent says about its machine. Two things are only
 * believed within what's known, because anyone holding the node's token
 * could send them: more CPUs, memory or GPUs than the node's capacity (to
 * draw workloads, and their secrets, from every organization), and a new
 * WireGuard key (to take the node's place in the mesh). Those wait in
 * `unconfirmed` for an admin; see `confirmHello`.
 */
export function recordHello(db: DbOrTx, nodeId: string, hello: AgentHello) {
	const row = db.select().from(node).where(eq(node.id, nodeId)).get();
	// the agent connecting again after its provider restarted the machine means it's back
	const action = row?.machineAction;
	const back =
		action?.state === 'waiting' && action.sentAt && Date.parse(action.sentAt) <= Date.now();
	const now = new Date().toISOString();
	const unconfirmed: UnconfirmedHello = { at: now };

	// a resize Tramline made changes the machine's size; anything else growing it is held back
	let capacity = row?.capacity ?? capacityOf(hello);
	let info = hello;
	if (back && action?.kind === 'resize') capacity = capacityOf(hello);
	else if (exceeds(hello, capacity)) {
		unconfirmed.capacity = { cpus: hello.cpus, memoryMb: hello.memoryMb, gpus: hello.gpus };
		info = {
			...hello,
			cpus: Math.min(hello.cpus, capacity.cpus),
			memoryMb: Math.min(hello.memoryMb, Math.floor(capacity.memoryMb * MEMORY_SLACK)),
			...(hello.gpus ? { gpus: hello.gpus.slice(0, capacity.gpus) } : {})
		};
	}

	// a node keeps its first WireGuard key
	const mesh = hello.mesh;
	const keyChanged = !!mesh && !!row?.meshPublicKey && mesh.publicKey !== row.meshPublicKey;
	if (keyChanged) {
		unconfirmed.mesh = { publicKey: mesh.publicKey, endpoint: mesh.endpoint ?? null };
		// what's kept of the agent's mesh is what it had
		info = { ...info, mesh: row?.info?.mesh ?? null };
	}

	db.update(node)
		.set({
			info,
			capacity,
			unconfirmed: unconfirmed.capacity || unconfirmed.mesh ? unconfirmed : null,
			error: hello.docker ? null : (hello.dockerError ?? 'Docker is unavailable'),
			lastSeenAt: new Date(),
			...(back ? { machineAction: null } : {}),
			// the machine can be back before its provider says it's done: see `machineActionSent`
			...(action?.state === 'working'
				? {
						machineAction: {
							...action,
							cameBack: { cpus: hello.cpus, memoryMb: hello.memoryMb, gpus: hello.gpus }
						}
					}
				: {}),
			...(mesh && !keyChanged
				? {
						meshPublicKey: mesh.publicKey,
						meshAddress: row?.meshAddress ?? nextMeshAddress(db),
						meshEndpoint: meshEndpointFor(row, mesh.endpoint ?? null)
					}
				: {})
		})
		.where(eq(node.id, nodeId))
		.run();
	notifyNodes();
}

/**
 * The provider has restarted or resized a node's machine. Its agent's next
 * hello means it's back, unless that came while the provider was still
 * finishing: there won't be another, so what it said then counts.
 */
export function machineActionSent(db: DbOrTx, nodeId: string) {
	const row = db.select().from(node).where(eq(node.id, nodeId)).get();
	const action = row?.machineAction;
	if (!row || action?.state !== 'working') return;
	const { cameBack, ...rest } = action;
	const resized = action.kind === 'resize';
	const before = row.capacity;
	// a hello with the old size was from before the resize
	const back =
		cameBack &&
		(!resized ||
			!before ||
			cameBack.cpus !== before.cpus ||
			Math.abs(cameBack.memoryMb - before.memoryMb) > before.memoryMb * (MEMORY_SLACK - 1) ||
			(cameBack.gpus?.length ?? 0) !== before.gpus);
	db.update(node)
		.set(
			back
				? {
						machineAction: null,
						...(resized
							? {
									capacity: capacityOf(cameBack),
									info: row.info && { ...row.info, ...cameBack },
									unconfirmed: row.unconfirmed?.mesh
										? { at: row.unconfirmed.at, mesh: row.unconfirmed.mesh }
										: null
								}
							: {})
					}
				: { machineAction: { ...rest, state: 'waiting', sentAt: new Date().toISOString() } }
		)
		.where(eq(node.id, nodeId))
		.run();
	notifyNodes();
}

/**
 * An admin believes what the agent reported: its larger size becomes its
 * capacity, and its new WireGuard key replaces the old one.
 */
export function confirmHello(db: DbOrTx, nodeId: string) {
	const row = db.select().from(node).where(eq(node.id, nodeId)).get();
	const pending = row?.unconfirmed;
	if (!row || !pending) return false;
	const reported = pending.capacity;
	db.update(node)
		.set({
			unconfirmed: null,
			...(reported && row.info
				? {
						capacity: capacityOf(reported),
						info: { ...row.info, ...reported }
					}
				: {}),
			...(pending.mesh
				? {
						meshPublicKey: pending.mesh.publicKey,
						meshAddress: row.meshAddress ?? nextMeshAddress(db),
						meshEndpoint: meshEndpointFor(row, pending.mesh.endpoint)
					}
				: {})
		})
		.where(eq(node.id, nodeId))
		.run();
	notifyNodes();
	return true;
}

const IPV4_ENDPOINT = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Where other nodes reach this one, given the endpoint its agent was
 * configured with. One an admin set wins. Then the agent's, except that on
 * a machine an adapter created, its address is the one the provider reports
 * now: the agent's was found when the machine was set up, and a machine
 * stopped and started can come back with another. Without either, what was
 * there stays.
 */
export function meshEndpointFor(
	row: Pick<NodeRow, 'meshEndpoint' | 'meshEndpointPinned' | 'publicAddress'> | undefined,
	configured: string | null
) {
	if (row?.meshEndpointPinned) return row.meshEndpoint;
	if (!configured) return row?.meshEndpoint ?? null;
	const ip = configured.match(IPV4_ENDPOINT);
	return ip && row?.publicAddress && IPV4.test(row.publicAddress)
		? `${row.publicAddress}:${ip[2]}`
		: configured;
}

/** The mesh's private range. Docker's default pools and the CGNAT range Tailscale uses are avoided. */
export const MESH_CIDR = '10.231.0.0/16';

/** The lowest free address in the mesh range, from 10.231.0.1. */
export function nextMeshAddress(db: DbOrTx) {
	const taken = new Set(
		db
			.select({ address: node.meshAddress })
			.from(node)
			.all()
			.map((row) => row.address)
	);
	for (let n = 1; n < 65_535; n++) {
		const address = `10.231.${n >> 8}.${n & 255}`;
		if ((n & 255) !== 0 && (n & 255) !== 255 && !taken.has(address)) return address;
	}
	throw new Error('The mesh has no addresses left');
}

/**
 * How often a report that says nothing new is noted as a sign of life. Well
 * under `ONLINE_WINDOW_MS`, and a fraction of the writes of noting each one.
 */
export const SEEN_EVERY_MS = 5_000;

/** Whether a stored row already says what a report does. */
const same = (row: Record<string, unknown> | undefined, values: Record<string, unknown>) =>
	!!row &&
	Object.entries(values).every(
		([key, v]) => JSON.stringify(row[key] ?? null) === JSON.stringify(v ?? null)
	);

/** Rows this connection has written so far, cascades included. */
const written = (db: DbOrTx) => db.get<{ n: number }>(sql`select total_changes() as n`).n;

/**
 * Brings what's known about a node in line with what its agent just
 * observed. Reports come every couple of seconds and mostly repeat the last
 * one, so only what differs is written. Returns whether anything did, beyond
 * the node still being there.
 */
export function recordReport(db: DbOrTx, nodeId: string, report: AgentReportInput): boolean {
	return db.transaction((tx) => {
		const before = written(tx);
		// a node speaks only for the replicas placed on it: a report about another node's
		// deployment (a stolen node token, or a stale one) is ignored
		const reportedIds = [
			...new Set([
				...report.containers.map((c) => c.deploymentId),
				...(report.builds ?? []).map((b) => b.deploymentId),
				...(report.security ?? []).map((s) => s.deploymentId)
			])
		];
		const placed = new Map(
			reportedIds.length
				? tx
						.select({
							id: deployment.id,
							nodeId: deployment.nodeId,
							replicaNodes: deployment.replicaNodes,
							serviceId: deployment.serviceId,
							environmentId: deployment.environmentId
						})
						.from(deployment)
						.where(and(onNode(nodeId), inArray(deployment.id, reportedIds)))
						.all()
						.map((row) => [row.id, row])
				: []
		);
		const runNamesByDeployment = new Map<string, Set<string>>();
		for (const run of runningRuns(tx, [...placed.keys()])) {
			const set = runNamesByDeployment.get(run.deploymentId) ?? new Set<string>();
			set.add(runContainerName(run.id));
			runNamesByDeployment.set(run.deploymentId, set);
		}
		const known = new Map(
			tx
				.select()
				.from(container)
				.where(eq(container.nodeId, nodeId))
				.all()
				.map((row) => [row.name, row])
		);
		const reported = new Set<string>();
		for (const c of report.containers) {
			const dep = placed.get(c.deploymentId);
			if (!dep || replicaNode(dep, c.replica) !== nodeId) continue;
			const expectedName = containerName(c.deploymentId, c.replica);
			const allowedCron = runNamesByDeployment.get(c.deploymentId)?.has(c.name) ?? false;
			if (c.name !== expectedName && !allowedCron) continue;
			reported.add(c.name);
			const values = {
				name: c.name,
				nodeId,
				deploymentId: c.deploymentId,
				replica: c.replica,
				state: c.state,
				healthy: c.healthy,
				exitCode: c.exitCode,
				restartCount: c.restartCount,
				error: c.error,
				startedAt: c.startedAt ? new Date(c.startedAt) : null,
				imageDigest: c.imageDigest ?? null
			};
			if (same(known.get(c.name), values)) continue;
			tx.insert(container)
				.values(values)
				.onConflictDoUpdate({ target: container.name, set: values })
				.run();
		}
		for (const name of known.keys()) {
			if (!reported.has(name)) tx.delete(container).where(eq(container.name, name)).run();
		}
		if (report.volumes) {
			recordVolumes(tx, nodeId, report.volumes);
			recordCopiesGone(tx, nodeId, report.volumes);
		}
		if (report.transfers) recordTransferReports(tx, nodeId, report.transfers);
		recordJobReports(tx, nodeId, {
			backups: report.backups ?? [],
			restores: report.restores ?? [],
			drills: report.drills ?? []
		});
		const building = new Map(
			tx
				.select()
				.from(build)
				.where(eq(build.nodeId, nodeId))
				.all()
				.map((row) => [row.deploymentId, row])
		);
		for (const b of report.builds ?? []) {
			// builds and scans run on the deployment's own node
			if (placed.get(b.deploymentId)?.nodeId !== nodeId) continue;
			const values = {
				deploymentId: b.deploymentId,
				nodeId,
				state: b.state,
				image: b.image,
				commit: b.commit,
				error: b.error,
				scan: b.scan ?? null
			};
			const row = building.get(b.deploymentId);
			building.delete(b.deploymentId);
			if (same(row, values)) continue;
			tx.insert(build)
				.values(values)
				.onConflictDoUpdate({ target: build.deploymentId, set: values })
				.run();
		}
		for (const id of building.keys()) tx.delete(build).where(eq(build.deploymentId, id)).run();

		const self = tx.select().from(node).where(eq(node.id, nodeId)).get();
		const said = {
			revision: report.revision,
			error: report.dockerError ?? null,
			// older agents don't say, which leaves it unknown
			...(report.containment ? { containment: report.containment } : {}),
			...(report.sshWatch ? { sshWatch: report.sshWatch } : {}),
			certificates: report.certificates ?? null
		};
		const repeats = same(self, said);
		const seenFor = Date.now() - (self?.lastSeenAt?.getTime() ?? 0);
		if (!repeats || seenFor < 0 || seenFor >= SEEN_EVERY_MS) {
			tx.update(node)
				.set({ lastSeenAt: new Date(), ...said })
				.where(eq(node.id, nodeId))
				.run();
		}
		// coming back online is news; still being there isn't
		const news = !repeats || seenFor < 0 || seenFor >= ONLINE_WINDOW_MS;
		const heartbeat = !news && seenFor >= SEEN_EVERY_MS ? 1 : 0;
		// self-hosted buckets: which keys Garage has, and what it holds
		if (report.buckets) recordBucketReports(tx, nodeId, report.buckets);
		if (report.agentUpdate) recordAgentUpdate(tx, nodeId, report.agentUpdate);
		if (report.controlPlaneUpdate) recordControlPlaneUpdate(tx, nodeId, report.controlPlaneUpdate);
		// what its service containers tried, counted by the minute; only for its own deployments
		const bucket = new Date(Math.floor(Date.now() / 60_000) * 60_000);
		for (const s of report.security ?? []) {
			const dep = placed.get(s.deploymentId);
			if (!dep) continue;
			tx.insert(securityEvent)
				.values({
					deploymentId: dep.id,
					serviceId: dep.serviceId,
					environmentId: dep.environmentId,
					nodeId,
					kind: s.kind,
					bucket,
					count: s.count
				})
				.onConflictDoUpdate({
					target: [securityEvent.deploymentId, securityEvent.kind, securityEvent.bucket],
					set: { count: sql`${securityEvent.count} + excluded.count` }
				})
				.run();
		}
		return written(tx) - before > heartbeat;
	});
}

/** How long an agent update may take before the Nodes page calls it failed. */
export const AGENT_UPDATE_TIMEOUT_MS = 15 * 60_000;

/** The update as it stands; one the agent never finished counts as failed after the timeout. */
export function agentUpdateState(update: AgentUpdate | null, now = Date.now()): AgentUpdate | null {
	if (!update || update.finishedAt) return update;
	if (now - Date.parse(update.requestedAt) < AGENT_UPDATE_TIMEOUT_MS) return update;
	return {
		...update,
		state: 'failed',
		error: update.error ?? "The agent didn't finish updating within 15 minutes",
		finishedAt: new Date(Date.parse(update.requestedAt) + AGENT_UPDATE_TIMEOUT_MS).toISOString()
	};
}

/** Progress the agent reports on the update it was asked for; reports about any other are ignored. */
function recordAgentUpdate(
	db: DbOrTx,
	nodeId: string,
	report: NonNullable<AgentReportInput['agentUpdate']>
) {
	const row = db
		.select({ agentUpdate: node.agentUpdate })
		.from(node)
		.where(eq(node.id, nodeId))
		.get();
	const current = row?.agentUpdate;
	if (!current || current.id !== report.id || current.finishedAt) return;
	const done = report.state !== 'running';
	const next: AgentUpdate = {
		...current,
		state: report.state,
		detail: report.detail ?? null,
		error: report.error ?? null,
		finishedAt: done ? new Date().toISOString() : null
	};
	if (JSON.stringify(next) === JSON.stringify(current)) return;
	db.update(node).set({ agentUpdate: next }).where(eq(node.id, nodeId)).run();
	if (done) notifyNodes();
}
