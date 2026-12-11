import type { GpuRequest } from '@tramline/contracts';
import { and, asc, desc, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { build, container, deployment, node, service, serviceMove } from '../../db/schema';
import { describeGpus, freeGpus, gpuMatches, gpuRequest, heldOn, nodeGpus } from '../gpus';
import { mayUseSpot, nodesOf, replicaRequest, reservedOn } from '../placement';
import { ONLINE_WINDOW_MS } from '../registry';
import { volumeFor } from '../volumes';
import {
	buildFloorMb,
	buildMemoryMb,
	isBuild,
	reservedByServices,
	roomToBuild
} from '../build-memory';
import { credentialsWaiting } from '../../domain/buckets/lifecycle';
import { knowsRegistry, registryImage } from '../image-registry';

export type DeploymentRow = typeof deployment.$inferSelect;
export type ContainerRow = typeof container.$inferSelect;
export type BuildRow = typeof build.$inferSelect;
export type NodeRow = typeof node.$inferSelect;
export type Status = DeploymentRow['status'];

export interface Transition {
	status?: Status;
	message: string | null;
	nodeId?: string;
	/** Where each replica runs, when they are spread; null puts them all on `nodeId`. */
	replicaNodes?: string[] | null;
	startedAt?: Date;
	/** Other columns to update, e.g. the built image. */
	set?: Partial<Pick<DeploymentRow, 'image' | 'resolvedImage' | 'commit' | 'scan' | 'replicaGpus'>>;
	/** Written to the deployment's log. */
	log?: string;
}

export interface Cluster {
	online: NodeRow[];
	all: NodeRow[];
	/** Deployments already placed (live, or scheduled earlier in this pass). */
	placed: DeploymentRow[];
	/** Node pools, for the environment each one's machines are kept for. */
	pools?: Map<string, { forEnvironment: boolean; environmentId: string | null }>;
	/** The node hosting the image registry, while it's online: images there can be pulled anywhere. */
	registry?: string | null;
}

/** A pool's machines take only its environment's work; a pool's whose environment was deleted take none. */
export function servesEnvironment(n: NodeRow, environmentId: string, pools: Cluster['pools']) {
	const pool = n.poolId ? pools?.get(n.poolId) : undefined;
	return !pool?.forEnvironment || pool.environmentId === environmentId;
}

/**
 * Picks a node for a queued deployment.
 *
 * Hard rules: a service with a volume runs where its data is, and a service
 * pinned to a node runs only there, even when that node is cordoned (so a
 * database can always be redeployed, and you can place work on a node you
 * are still checking); cordoned nodes take nothing else; and every replica
 * needs room for its CPU and memory requests (a memory limit counts as the
 * request when there is none).
 *
 * Replicas of a registry image spread over as many nodes as there are,
 * fewest replicas first, and so do a built image's once it's in the install's
 * image registry. Otherwise, preferences: the node that built the image
 * (others don't have it, unless it's in the registry), a node already running
 * the same environment (which saves a hop over the mesh), and the least
 * loaded by its requests.
 */
export function schedule(db: Db, dep: DeploymentRow, cluster: Cluster, now: number): Transition {
	const { online, all, placed, pools, registry } = cluster;
	const named = (id: string) => all.find((n) => n.id === id)?.name ?? 'the node';

	// a service with a volume runs where its data is
	const home = dep.config.volume?.mountPath
		? volumeFor(db, dep.serviceId, dep.environmentId)?.nodeId
		: null;
	const pin = dep.config.deploy.node ?? null;
	if (home && pin && home !== pin) {
		return {
			message: `This service's volume is on ${named(home)}, but it is pinned to ${named(pin)}`
		};
	}
	if (pin && !all.some((n) => n.id === pin)) {
		return { message: 'Pinned to a node that no longer exists. Choose another in Settings.' };
	}

	// start order: wait for the services this one starts after to be online
	const before = notOnline(db, dep);
	if (before.length) {
		return {
			message: `Waiting for ${before.join(', ')} to be online, which ${before.length === 1 ? 'it starts' : 'they start'} after`
		};
	}

	// its data is on its way to another node: it starts there once it's arrived
	const moving = db
		.select({ to: serviceMove.toNodeName })
		.from(serviceMove)
		.where(
			and(
				eq(serviceMove.serviceId, dep.serviceId),
				eq(serviceMove.environmentId, dep.environmentId),
				eq(serviceMove.status, 'copying')
			)
		)
		.get();
	if (moving) return { message: `Waiting while its data is copied to ${moving.to}` };

	// getting credentials: the bucket keys its variables use
	const credentials = credentialsWaiting(db, dep);
	if (credentials) return { message: credentials };

	// spot machines take only work that allows them (and has no volume)
	const spotOk = mayUseSpot(dep.config);
	let candidates: NodeRow[];
	if (home) {
		candidates = online.filter((n) => n.id === home);
		if (!candidates.length) {
			return { message: `Waiting for ${named(home)}, which holds this service's volume` };
		}
	} else if (pin) {
		candidates = online.filter((n) => n.id === pin);
		if (!candidates.length) {
			return { message: `Waiting for ${named(pin)}, which this service is pinned to` };
		}
	} else {
		candidates = online.filter(
			(n) => !n.cordoned && servesEnvironment(n, dep.environmentId, pools) && (!n.spot || spotOk)
		);
	}

	// config files: an agent from before them would start the container without its files
	if (dep.config.deploy.files?.length && candidates.length) {
		const capable = candidates.filter((n) => n.info?.features?.includes('files'));
		if (!capable.length) {
			const names = candidates.map((n) => n.name).join(', ');
			return {
				message: `Waiting for a node whose agent can write this service's config files: update the agent on ${names}`
			};
		}
		candidates = capable;
	}

	// arguments for the image: an agent from before them would start it without them
	if (dep.config.deploy.args?.length && candidates.length) {
		const capable = candidates.filter((n) => n.info?.features?.includes('args'));
		if (!capable.length) {
			const names = candidates.map((n) => n.name).join(', ');
			return {
				message: `Waiting for a node whose agent can start this service's image with its arguments: update the agent on ${names}`
			};
		}
		candidates = capable;
	}

	// a self-hosted bucket: its agent loads keys into Garage, which an older one can't
	if (candidates.length && isBucket(db, dep.serviceId)) {
		const capable = candidates.filter((n) => n.info?.features?.includes('buckets'));
		if (!capable.length) {
			const names = candidates.map((n) => n.name).join(', ');
			return {
				message: `Waiting for a node whose agent can run buckets: update the agent on ${names}`
			};
		}
		candidates = capable;
	}

	// GPUs: only nodes that have enough of the right ones, and can hand them to containers
	const gpus = gpuRequest(dep.config);
	if (gpus && candidates.length) {
		const capable = candidates.filter(
			(n) => nodeGpus(n).filter((g) => gpuMatches(g, gpus)).length >= gpus.count
		);
		if (!capable.length) {
			const withoutRuntime = candidates.find((n) => n.info?.gpus?.length && !n.info.gpuRuntime);
			return {
				message: withoutRuntime
					? `Waiting for a node with ${describeGpus(gpus)}: ${withoutRuntime.name} has GPUs, but Docker there can't hand them to containers (install the NVIDIA container toolkit)`
					: `Waiting for a node with ${describeGpus(gpus)}`
			};
		}
		candidates = capable;
	}

	if (!candidates.length) {
		// a node whose agent is connected but can't run containers is the most useful thing to point at
		const broken = all.find(
			(n) => n.error && n.lastSeenAt && now - n.lastSeenAt.getTime() < ONLINE_WINDOW_MS
		);
		if (broken) return { message: `Waiting for a node: ${broken.name} reports "${broken.error}"` };
		return {
			message: !online.length
				? 'Waiting for a node to come online'
				: online.some((n) => !n.cordoned && !n.spot)
					? 'Waiting for a node: the online ones are kept for other environments'
					: online.some((n) => !n.cordoned)
						? "Waiting for a node: the online ones are spot machines, which this service doesn't allow (Settings → Deploy)"
						: 'Waiting for a node: every online node is cordoned'
		};
	}

	const others = placed.filter((d) => d.id !== dep.id);
	// a build going on a node holds the memory it was given there, on top of what services reserve
	const buildsOn = (n: NodeRow) => others.filter((d) => isBuild(d) && d.nodeId === n.id);
	const reserved = new Map(
		candidates.map((n) => {
			const services = reservedByServices(others, n.id);
			const builds = buildsOn(n);
			// what a build's service will need once it's built
			const pending = builds.reduce(
				(sum, d) => {
					const r = reservedOn(d, n.id);
					return { memoryMb: sum.memoryMb + r.memoryMb, cpus: sum.cpus + r.cpus };
				},
				{ memoryMb: 0, cpus: 0 }
			);
			// the agent builds one at a time, so one build's memory is held at once
			const building =
				builds.length && n.info?.memoryMb ? buildMemoryMb(n.info.memoryMb, services.memoryMb) : 0;
			return [
				n.id,
				{
					memoryMb: services.memoryMb + pending.memoryMb + building,
					cpus: services.cpus + pending.cpus
				}
			];
		})
	);
	const one = replicaRequest(dep.config);
	const cron = Boolean(dep.config.deploy.cronSchedule);
	const replicas = cron ? 1 : dep.config.deploy.replicas;
	// GPUs this service's older deployments hold are about to be free: they stop first (recreatePlan)
	const replaced = (d: DeploymentRow) =>
		d.serviceId === dep.serviceId &&
		d.environmentId === dep.environmentId &&
		d.createdAt.getTime() <= dep.createdAt.getTime();
	// unheld GPUs first, so a redeploy with GPUs to spare swaps without stopping the old one
	const free = new Map(
		gpus
			? candidates.map((n) => {
					const releasing = heldOn(others.filter(replaced), n.id);
					return [
						n.id,
						freeGpus(
							n,
							gpus,
							heldOn(
								others.filter((d) => !replaced(d)),
								n.id
							)
						).sort((a, b) => Number(releasing.has(a)) - Number(releasing.has(b)))
					];
				})
			: []
	);
	// nodes that haven't reported their size yet are given the benefit of the doubt
	const room = (n: NodeRow, count: number) => {
		const used = reserved.get(n.id)!;
		const memory =
			!one.memoryMb || !n.info?.memoryMb || n.info.memoryMb - used.memoryMb >= one.memoryMb * count;
		const cpu = !one.cpus || !n.info?.cpus || n.info.cpus - used.cpus >= one.cpus * count - 1e-9;
		const gpu = !gpus || free.get(n.id)!.length >= gpus.count * count;
		return memory && cpu && gpu;
	};
	// a built image lives on the node that built it; anywhere else builds it again, unless
	// it's in the registry, where any node whose agent knows the registry pulls it
	const builtOn =
		dep.config.source?.type === 'repo' && dep.image ? builder(db, dep.image) : undefined;
	const pullable = !!registry && !!registryImage(dep.image);
	const canPull = (n: NodeRow) => pullable && knowsRegistry(n);
	const buildsHere = (n: NodeRow) =>
		dep.config.source?.type === 'repo' && (!dep.image || (n.id !== builtOn && !canPull(n)));
	// a build needs memory left over on its node, or it could take the node down with it
	const buildRoom = (n: NodeRow) =>
		!buildsHere(n) ||
		!n.info?.memoryMb ||
		roomToBuild(n.info.memoryMb, reserved.get(n.id)!.memoryMb);
	// work that needs no GPU keeps off GPU nodes while others have room, so they stay free for it
	const gpuNode = (n: NodeRow) => Number(!gpus && nodeGpus(n).length > 0);
	// work that allows spot goes to spot machines first: they cost less, and keep others free
	const onDemand = (n: NodeRow) => Number(spotOk && !n.spot);

	const sameEnvironment = (n: NodeRow) =>
		others.filter((d) => nodesOf(d).includes(n.id) && d.environmentId === dep.environmentId).length;
	const load = (n: NodeRow, extra = 0) => {
		const used = reserved.get(n.id)!;
		const memory = n.info?.memoryMb ? (used.memoryMb + one.memoryMb * extra) / n.info.memoryMb : 0;
		const cpu = n.info?.cpus ? (used.cpus + one.cpus * extra) / n.info.cpus : 0;
		return n.info?.memoryMb || n.info?.cpus
			? Math.max(memory, cpu)
			: others.filter((d) => nodesOf(d).includes(n.id)).length;
	};

	// Replicas of a registry image spread across nodes, since every node can pull it, and so
	// do a built image's once it's in the install's registry. Otherwise a built image is only
	// on the node that built it, and data or a pin holds a service to one node.
	const spreadable =
		dep.config.source?.type === 'image'
			? candidates
			: pullable
				? candidates.filter((n) => canPull(n) || n.id === builtOn)
				: [];
	const spread = replicas > 1 && !home && !pin && spreadable.length > 0;
	let target: NodeRow;
	let replicaNodes: string[] | null = null;
	if (spread) {
		const count = new Map<string, number>();
		const chosen: NodeRow[] = [];
		for (let r = 0; r < replicas; r++) {
			const fits = spreadable.filter((n) => room(n, (count.get(n.id) ?? 0) + 1));
			if (!fits.length) return { message: waitingFor(one, replicas, gpus) };
			const best = fits
				.map((n, order) => ({ n, order }))
				.sort(
					(a, b) =>
						gpuNode(a.n) - gpuNode(b.n) ||
						(count.get(a.n.id) ?? 0) - (count.get(b.n.id) ?? 0) ||
						onDemand(a.n) - onDemand(b.n) ||
						sameEnvironment(b.n) - sameEnvironment(a.n) ||
						load(a.n, count.get(a.n.id) ?? 0) - load(b.n, count.get(b.n.id) ?? 0) ||
						a.order - b.order
				)[0]!.n;
			count.set(best.id, (count.get(best.id) ?? 0) + 1);
			chosen.push(best);
		}
		target = chosen[0]!;
		replicaNodes = count.size > 1 ? chosen.map((n) => n.id) : null;
	} else {
		const roomy = candidates.filter((n) => room(n, replicas));
		const fits = roomy.filter(buildRoom);
		if (!fits.length) {
			return {
				message: roomy.length ? waitingToBuild(roomy, buildsOn) : waitingFor(one, replicas, gpus)
			};
		}
		target = fits
			.map((n, order) => ({ n, order }))
			.sort(
				(a, b) =>
					Number(b.n.id === builtOn) - Number(a.n.id === builtOn) ||
					gpuNode(a.n) - gpuNode(b.n) ||
					onDemand(a.n) - onDemand(b.n) ||
					sameEnvironment(b.n) - sameEnvironment(a.n) ||
					load(a.n) - load(b.n) ||
					a.order - b.order
			)[0]!.n;
	}
	const where = replicaNodes
		? `nodes ${[...new Set(replicaNodes)].map(named).join(', ')}`
		: `node ${target.name}`;
	// each replica takes its GPUs from what's free on its node
	let replicaGpus: string[][] | null = null;
	if (gpus) {
		replicaGpus = [];
		for (let r = 0; r < replicas; r++) {
			const left = free.get(replicaNodes?.[r] ?? target.id)!;
			replicaGpus.push(left.splice(0, gpus.count));
		}
	}
	const gpuSet = gpus ? { replicaGpus } : {};
	const rebuild = Boolean(builtOn !== undefined && target.id !== builtOn && !canPull(target));
	const image = rebuild ? null : dep.image;

	if (dep.config.source?.type === 'image' && !image && scanMode(dep) !== 'off') {
		return {
			status: 'building',
			nodeId: target.id,
			replicaNodes,
			startedAt: new Date(now),
			message: 'Scanning image',
			log: `Scanning on node ${target.name}`,
			set: gpuSet
		};
	}
	if (dep.config.source?.type === 'repo' && !image) {
		return {
			status: 'building',
			nodeId: target.id,
			replicaNodes: null,
			startedAt: new Date(now),
			message: 'Waiting for the builder',
			log: rebuild
				? `Building on node ${target.name} (the image is on another node)`
				: `Building on node ${target.name}`,
			set: { ...gpuSet, ...(rebuild ? { image: null } : {}) }
		};
	}
	return {
		status: 'deploying',
		nodeId: target.id,
		replicaNodes,
		startedAt: new Date(now),
		message: 'Pulling image',
		log: `Scheduled on ${where}${replicaGpus ? ` with GPU ${replicaGpus.map((g) => g.join(', ')).join('; ')}` : ''}`,
		set: gpuSet
	};
}

/** Why a build can't be placed yet: the nodes with room for the service have none left to build it. */
function waitingToBuild(nodes: NodeRow[], buildsOn: (n: NodeRow) => DeploymentRow[]) {
	const busy = nodes.find((n) => buildsOn(n).length);
	if (busy) {
		return `Waiting for the build on ${busy.name} to finish: there isn't memory there for another`;
	}
	const need = Math.min(...nodes.map((n) => buildFloorMb(n.info!.memoryMb)));
	return `Waiting for a node with ${need} MB of memory free to build this service`;
}

/** Why a deployment can't be placed yet: no node has room for its requests. */
function waitingFor(
	one: { memoryMb: number; cpus: number },
	replicas: number,
	gpus: GpuRequest | null = null
) {
	const each = [
		one.memoryMb ? `${one.memoryMb} MB of memory` : null,
		one.cpus ? `${one.cpus} CPU` : null,
		gpus ? describeGpus(gpus) : null
	]
		.filter(Boolean)
		.join(' and ');
	return replicas > 1
		? `Waiting for room for ${replicas} replicas with ${each} each`
		: `Waiting for a node with ${each} free`;
}

/** The node that built an image: the first deployment that ran it. */
function builder(db: Db, image: string) {
	return (
		db
			.select({ nodeId: deployment.nodeId })
			.from(deployment)
			.where(and(eq(deployment.image, image), isNotNull(deployment.nodeId)))
			.orderBy(asc(deployment.createdAt))
			.limit(1)
			.get()?.nodeId ?? null
	);
}

/** Snapshots taken before scanning existed scan in the default mode. */
const scanMode = (dep: DeploymentRow) => dep.config.build.scan ?? 'warn';

const isBucket = (db: Db, serviceId: string) =>
	db.select({ kind: service.kind }).from(service).where(eq(service.id, serviceId)).get()?.kind ===
	'bucket';

/**
 * The services a deployment starts after (`deploy.dependsOn`, by name, in its
 * environment) whose latest deployment isn't online yet. A name that matches
 * no service doesn't hold it up.
 */
export function notOnline(db: Db, dep: DeploymentRow): string[] {
	const names = dep.config.deploy.dependsOn ?? [];
	if (!names.length) return [];
	const own = db
		.select({ projectId: service.projectId })
		.from(service)
		.where(eq(service.id, dep.serviceId))
		.get();
	if (!own) return [];
	const named = db
		.select({ id: service.id, name: service.name })
		.from(service)
		.where(and(eq(service.projectId, own.projectId), inArray(service.name, names)))
		.all();
	return named
		.filter((svc) => {
			const latest = db
				.select({ status: deployment.status })
				.from(deployment)
				.where(
					and(
						eq(deployment.serviceId, svc.id),
						eq(deployment.environmentId, dep.environmentId),
						ne(deployment.status, 'removed')
					)
				)
				.orderBy(desc(deployment.createdAt))
				.get();
			return latest?.status !== 'active';
		})
		.map((svc) => svc.name);
}
