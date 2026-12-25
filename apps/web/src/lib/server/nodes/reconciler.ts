import { asc, eq, inArray, or } from 'drizzle-orm';
import type { Db } from '../db/client';
import { build, container, deployment, node, nodePool } from '../db/schema';
import type { PlatformSettings } from '../settings';
import { notifyNodes } from './bus';
import { runCronSchedules } from './cron';
import { systemLog } from './logs';
import { replicaNode } from './placement';
import {
	announce,
	BUILD_TIMEOUT_MS,
	building,
	DEPLOY_TIMEOUT_MS,
	health,
	pin,
	progress,
	STABLE_AFTER_MS,
	STARTUP_GRACE_MS,
	STARTUP_RESTARTS,
	supersede,
	waitForPrevious
} from './reconciler/lifecycle';
import {
	schedule,
	servesEnvironment,
	type ContainerRow,
	type DeploymentRow,
	type Transition
} from './reconciler/schedule';
import { ensureRegistryHost, knowsRegistry } from './image-registry';
import { isOnline } from './registry';
import { PRE_DEPLOY_RUNNING, preDeploy, preDeployRuns, preparing } from './predeploy';
import { ensureVolume, recreatePlan } from './volumes';
import { advanceMoves } from '../domain/moves';

export {
	BUILD_TIMEOUT_MS,
	DEPLOY_TIMEOUT_MS,
	servesEnvironment,
	STABLE_AFTER_MS,
	STARTUP_GRACE_MS,
	STARTUP_RESTARTS
};

/**
 * Moves deployments through their lifecycle based on node availability and
 * what agents report:
 *
 *   queued → building → deploying → active ⇄ crashed
 *                  ↘ failed     ↘ failed
 *
 * Source deployments build first, and registry images are pulled and scanned
 * in the same stage unless scanning is off; redeploys of a built or pinned
 * image skip straight to deploying.
 *
 * A deployment going live marks the previous live deployment of the same
 * service and environment `removed`, so its containers are torn down only
 * after the replacement is healthy. Services with a volume are the exception:
 * the old deployment stops first, then the new one starts (see recreatePlan).
 */
export function reconcile(db: Db, settings: PlatformSettings, now = Date.now()) {
	const changed = new Map<string, DeploymentRow>();
	const apply = (dep: DeploymentRow, t: Transition) => {
		const status = t.status ?? dep.status;
		const extra = Object.entries(t.set ?? {}).filter(
			([key, value]) => dep[key as keyof DeploymentRow] !== value
		);
		const replicaNodes = t.replicaNodes !== undefined ? t.replicaNodes : dep.replicaNodes;
		// null takes it off its node: a build that's placed afterwards goes back to the queue
		const nodeId = t.nodeId !== undefined ? t.nodeId : dep.nodeId;
		if (
			status === dep.status &&
			t.message === dep.message &&
			nodeId === dep.nodeId &&
			JSON.stringify(replicaNodes) === JSON.stringify(dep.replicaNodes) &&
			!extra.length
		) {
			return;
		}
		const row = db
			.update(deployment)
			.set({
				status,
				message: t.message,
				nodeId,
				replicaNodes,
				startedAt: t.startedAt ?? dep.startedAt,
				...Object.fromEntries(extra)
			})
			.where(eq(deployment.id, dep.id))
			.returning()
			.get()!;
		if (t.log) systemLog(settings.dataDir, dep.id, t.log);
		changed.set(dep.id, row);
	};

	// services moving between nodes: switched over once their data has crossed, or given up
	advanceMoves(db, settings, now);
	// a second node in the mesh brings the image registry
	ensureRegistryHost(db, now);
	const nodes = db.select().from(node).orderBy(asc(node.createdAt)).all();
	const online = nodes.filter((n) => isOnline(n, now));
	const registryHost = online.find((n) => n.registry && knowsRegistry(n))?.id ?? null;
	const pools = new Map(
		db
			.select({
				id: nodePool.id,
				name: nodePool.name,
				forEnvironment: nodePool.forEnvironment,
				environmentId: nodePool.environmentId,
				builds: nodePool.builds,
				removing: nodePool.removing,
				maxNodes: nodePool.maxNodes
			})
			.from(nodePool)
			.all()
			.map((p) => [p.id, p])
	);

	const active = db
		.select()
		.from(deployment)
		.where(inArray(deployment.status, ['queued', 'building', 'deploying', 'active', 'crashed']))
		.orderBy(asc(deployment.createdAt), asc(deployment.id))
		.all();
	// only what each replica's node says counts (recordReport already enforces it). Every
	// deployment with a container or build, not just live ones: a stopping one's containers hold
	// back its replacement. Not the whole history, which only grows
	const placement = new Map(
		db
			.select({
				id: deployment.id,
				nodeId: deployment.nodeId,
				replicaNodes: deployment.replicaNodes
			})
			.from(deployment)
			.where(
				or(
					inArray(deployment.id, db.select({ id: container.deploymentId }).from(container)),
					inArray(deployment.id, db.select({ id: build.deploymentId }).from(build))
				)
			)
			.all()
			.map((d) => [d.id, d])
	);
	const containers = Map.groupBy(
		db
			.select()
			.from(container)
			.all()
			.filter((row: ContainerRow) => {
				const dep = placement.get(row.deploymentId);
				return dep !== undefined && replicaNode(dep, row.replica) === row.nodeId;
			}),
		(row: ContainerRow) => row.deploymentId
	);
	// builds and scans happen on the deployment's own node
	const builds = new Map(
		db
			.select()
			.from(build)
			.all()
			.filter((row) => placement.get(row.deploymentId)?.nodeId === row.nodeId)
			.map((row) => [row.deploymentId, row])
	);

	// schedule first, so the recreate plan below sees what was just scheduled
	const placed = active.filter((d) => d.status !== 'queued' && d.nodeId);
	for (const dep of active.filter((d) => d.status === 'queued')) {
		const t = schedule(db, dep, { online, all: nodes, placed, pools, registry: registryHost }, now);
		apply(dep, t);
		if (t.nodeId) {
			placed.push({
				...dep,
				status: t.status ?? dep.status,
				nodeId: t.nodeId,
				replicaNodes: t.replicaNodes ?? null,
				replicaGpus: t.set?.replicaGpus ?? null
			});
		}
		// the volume lives on the node the service first ran on
		if (t.nodeId && dep.config.volume?.mountPath) {
			ensureVolume(db, dep.serviceId, dep.environmentId, t.nodeId);
		}
	}
	const current = active.map((dep) => changed.get(dep.id) ?? dep);
	const preRuns = preDeployRuns(db, current);
	// services with a pre-deploy command going: one at a time, oldest deploy first
	const instance = (d: DeploymentRow) => `${d.serviceId}:${d.environmentId}`;
	const commandRunning = new Set(
		current.filter((d) => preRuns.get(d.id)?.status === 'running').map(instance)
	);
	const recreate = recreatePlan(current, new Set(containers.keys()), preparing(current, preRuns));

	for (const dep of current) {
		const replicas = containers.get(dep.id) ?? [];
		if (dep.status === 'queued') continue;
		if (dep.status === 'building') apply(dep, building(dep, builds.get(dep.id), now));
		else if (dep.status === 'deploying') {
			const run = preRuns.get(dep.id);
			const pre = preDeploy(
				db,
				settings.dataDir,
				dep,
				run,
				now,
				!run && commandRunning.has(instance(dep))
			);
			if (pre?.message === PRE_DEPLOY_RUNNING) commandRunning.add(instance(dep));
			if (pre) {
				apply(dep, pre);
				continue;
			}
			const t = recreate.waiting.has(dep.id)
				? waitForPrevious(dep, now)
				: progress(dep, replicas, now);
			apply(dep, { ...t, set: pin(dep, replicas) });
			if (t.status === 'active') supersede(db, dep, apply);
		} else if (recreate.stopped.has(dep.id)) {
			apply(dep, { message: `Stopping for ${recreate.stopped.get(dep.id)}` });
		} else apply(dep, { ...health(dep, replicas), set: pin(dep, replicas) });
	}

	// and again, for deployments that just came up on a move's target
	if (changed.size) advanceMoves(db, settings, now);
	const runs = runCronSchedules(db, settings.dataDir, new Date(now));
	if (changed.size || runs.length) {
		notifyNodes();
		announce(db, [...changed.values(), ...runs]);
	}
	return [...changed.values()];
}
