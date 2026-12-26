import {
	DEFAULT_SERVICE_CONFIG,
	mergeConfig,
	replaceReferences,
	type DesiredBuild,
	type DesiredScan,
	type DesiredContainer,
	type DesiredState,
	type IngressRoute,
	type PublicPort
} from '@tramline/contracts';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { Secrets } from '../crypto';
import type { DbOrTx } from '../db/client';
import {
	container,
	deployment,
	node,
	project,
	service,
	serviceInstance,
	volume
} from '../db/schema';
import { tcpProxyHost, usesTls, type PlatformSettings } from '../settings';
import { runContainerName, runningRuns } from './cron';
import {
	meshAlias,
	meshExports,
	meshMembers,
	meshNetworkName,
	meshPorts,
	outsidePorts,
	planMesh,
	planOutside,
	planTcpProxies
} from './mesh';
import { buildMemoryMb, reservedByServices } from './build-memory';
import { onNode, replicaNode } from './placement';
import { pendingBucketRequests } from './bucket-relay';
import { pendingQueries } from './queries';
import { deletedVolumes, recreatePlan, volumeName } from './volumes';

export {
	builtImageTag,
	containerName,
	deploymentAlias,
	networkName,
	RUNNING_STATUSES
} from './names';
import {
	builtImageTag,
	containerName,
	deploymentAlias,
	networkName,
	RUNNING_STATUSES
} from './names';
import { forwardedFrom } from '../domain/public-ports';
import { backupJobs, backupNetworks } from '../domain/backups';
import { movingAway, staleCopies, transferJobs, transferRoutes } from '../domain/moves';
import { certificateHost, verifiedHostnames } from '../domain/domains';
import { openGates } from '../domain/open';
import { desiredTunnel, TUNNEL_INGRESS_PORT, tunnelIngressNode } from '../domain/public-access';
import { preDeployRuns, preparing } from './predeploy';
import type { AgentUpdate } from '../db/schema/nodes';
import { agentUpdateState } from './registry';
import { spotNoticeFor } from './spot-notice';
import { pendingUpdate } from '../updates';
import { desiredBucket, withBucketKeys } from '../domain/buckets/lifecycle';
import {
	desiredRegistry,
	knowsRegistry,
	registryFor,
	registryHost,
	registryRepository
} from './image-registry';

/** An update the agent should run: asked for, and not finished or timed out. */
function pendingAgentUpdate(update: AgentUpdate | null) {
	const current = agentUpdateState(update);
	return current && !current.finishedAt ? { id: current.id } : null;
}

/**
 * Everything one node should be running. Deterministic: the same database
 * state always produces the same document and revision.
 */
export function buildDesiredState(
	db: DbOrTx,
	secrets: Secrets,
	settings: PlatformSettings,
	nodeId: string
): DesiredState {
	const rows = db
		.select({
			deployment,
			domain: serviceInstance.domain,
			icon: service.icon,
			kind: service.kind,
			organizationId: project.organizationId
		})
		.from(deployment)
		.innerJoin(
			serviceInstance,
			and(
				eq(serviceInstance.serviceId, deployment.serviceId),
				eq(serviceInstance.environmentId, deployment.environmentId)
			)
		)
		.innerJoin(service, eq(service.id, deployment.serviceId))
		.innerJoin(project, eq(project.id, service.projectId))
		.where(and(onNode(nodeId), inArray(deployment.status, [...RUNNING_STATUSES, 'building'])))
		.orderBy(deployment.id)
		.all();

	const reported = new Set(
		db
			.select({ deploymentId: container.deploymentId })
			.from(container)
			.where(eq(container.nodeId, nodeId))
			.all()
			.map((row) => row.deploymentId)
	);
	const preRuns = preDeployRuns(
		db,
		rows.map((row) => row.deployment)
	);
	const preparingIds = preparing(
		rows.map((row) => row.deployment),
		preRuns
	);
	const recreate = recreatePlan(
		rows.map((row) => row.deployment),
		reported,
		preparingIds
	);

	const hostnames = verifiedHostnames(db);
	const serviceIds = [...new Set(rows.map((row) => row.deployment.serviceId))];
	const volumesByInstance = new Map(
		(serviceIds.length
			? db
					.select({
						id: volume.id,
						serviceId: volume.serviceId,
						environmentId: volume.environmentId
					})
					.from(volume)
					.where(inArray(volume.serviceId, serviceIds))
					.all()
			: []
		)
			.filter((v) => v.serviceId !== null && v.environmentId !== null)
			.map((v) => [`${v.serviceId}:${v.environmentId}`, v])
	);
	const runs = Map.groupBy(
		runningRuns(
			db,
			rows.map((row) => row.deployment.id)
		),
		(run) => run.deploymentId
	);
	const away = movingAway(db, nodeId);
	const containers: DesiredContainer[] = [];
	const builds: DesiredBuild[] = [];
	// builds whose image runs on another node: theirs has to reach the registry
	const placedAfter = new Set<string>();
	const scans: DesiredScan[] = [];
	const routes: IngressRoute[] = [];
	// private addresses: only an agent that lets in nothing but their keys may serve them
	const gates = openGates(db, secrets);
	const info = db.select({ info: node.info }).from(node).where(eq(node.id, nodeId)).get()?.info;
	const gatesHere = !!info?.features?.includes('private-routes');
	// a build gets what the node has left once its services have their share (the scheduler counts the same)
	const buildMemory = info?.memoryMb
		? buildMemoryMb(
				info.memoryMb,
				reservedByServices(
					rows.map((row) => row.deployment),
					nodeId
				).memoryMb
			)
		: null;
	const gate = (domainId: string) => ({
		gate: { keys: gates.get(domainId) ?? [], signIn: settings.publicUrl ?? null }
	});
	// served through the Cloudflare tunnel, by the node that runs its connector
	const tunnelRoutes: IngressRoute[] = [];
	const servesTunnel = tunnelIngressNode(db) === nodeId;
	const certificates = new Map<string, string[]>();
	const networks = new Set<string>();

	for (const { deployment: dep, domain, icon, kind, organizationId } of rows) {
		// snapshots taken before a field existed pick up its default
		const config = mergeConfig(DEFAULT_SERVICE_CONFIG, dep.config);
		// bucket keys go in here, so a replaced key reaches the next container started
		const env = withBucketKeys(
			db,
			secrets,
			dep.environmentId,
			JSON.parse(secrets.decrypt(dep.variables)) as Record<string, string>
		);
		// a self-hosted bucket's Garage: the bucket and keys its agent loads into it
		const bucket =
			kind === 'bucket'
				? desiredBucket(db, secrets, { kind, id: dep.serviceId }, dep.environmentId)
				: null;

		if (dep.status === 'building') {
			// builds and scans run on the deployment's own node
			if (dep.nodeId !== nodeId) continue;
			if (config.source?.type === 'image') {
				if (config.build.scan !== 'off') {
					scans.push({ deploymentId: dep.id, image: config.source.image, scan: config.build.scan });
				}
				continue;
			}
			if (config.source?.type !== 'repo') continue;
			if (dep.placeAfterBuild) placedAfter.add(dep.id);
			builds.push({
				deploymentId: dep.id,
				serviceId: dep.serviceId,
				organizationId,
				repo: config.source.repo,
				ref: config.source.branch,
				commit: dep.commit,
				token: null,
				rootDirectory: config.source.rootDirectory,
				builder: config.build.builder,
				dockerfilePath: config.build.dockerfilePath,
				buildCommand: config.build.buildCommand,
				startCommand: config.deploy.startCommand,
				image: builtImageTag(dep.serviceId, dep.id),
				// every variable is available to the build, as on Railway, but only as a BuildKit secret
				secrets: env,
				scan: config.build.scan,
				memoryMb: buildMemory
			});
			continue;
		}

		// a built image, or the configured one
		const image = dep.image ?? (config.source?.type === 'image' ? config.source.image : null);
		if (!image) continue;
		// volume services (and GPU ones short of GPUs): the old deployment stops before the new one starts
		if (recreate.stopped.has(dep.id) || recreate.waiting.has(dep.id)) continue;
		// its data just moved to another node, where it's starting
		if (away.has(`${dep.serviceId}:${dep.environmentId}`)) continue;
		const mountPath = config.volume.mountPath;
		const vol = mountPath
			? volumesByInstance.get(`${dep.serviceId}:${dep.environmentId}`)
			: undefined;
		const volumes = vol && mountPath ? [{ name: volumeName(vol.id), target: mountPath }] : [];
		const network = networkName(dep.environmentId);
		networks.add(network);
		const aliases = [env.TRAMLINE_PRIVATE_DOMAIN, deploymentAlias(dep.id)].filter(
			(alias): alias is string => Boolean(alias)
		);

		// a database reached from outside speaks TLS itself; it comes with the TCP proxy, so it
		// starts on a deploy, never by surprise on an upgrade
		const tls =
			kind === 'database' && icon === 'postgres' && config.networking.tcpProxy
				? {
						kind: 'postgres' as const,
						names: [
							env.TRAMLINE_PRIVATE_DOMAIN ?? deploymentAlias(dep.id),
							tcpProxyHost(settings, domain)
						]
					}
				: null;

		// before its replicas, a deploy's pre-deploy command: once, on its own node, without
		// the volume (the version it replaces may still be using it)
		if (preparingIds.has(dep.id)) {
			if (dep.nodeId !== nodeId) continue;
			for (const run of runs.get(dep.id) ?? []) {
				if (run.trigger !== 'predeploy') continue;
				containers.push({
					name: runContainerName(run.id),
					deploymentId: dep.id,
					serviceId: dep.serviceId,
					environmentId: dep.environmentId,
					replica: 0,
					image,
					command: config.deploy.preDeployCommand!,
					env,
					network,
					aliases: [],
					restartPolicy: 'never',
					port: null,
					healthcheckPath: null,
					memoryMb: config.deploy.memoryMb,
					readOnlyRootFilesystem: config.deploy.readOnlyRootFilesystem,
					volumes: [],
					tls: null,
					...privateFor(config),
					...filesFor(config, env)
				});
			}
			continue;
		}

		// a cron service only has containers while a run is going
		if (config.deploy.cronSchedule) {
			if (dep.nodeId !== nodeId) continue;
			for (const run of runs.get(dep.id) ?? []) {
				containers.push({
					name: runContainerName(run.id),
					deploymentId: dep.id,
					serviceId: dep.serviceId,
					environmentId: dep.environmentId,
					replica: 0,
					image,
					command: config.deploy.startCommand,
					env,
					network,
					aliases: [],
					restartPolicy: 'never',
					port: null,
					healthcheckPath: null,
					memoryMb: config.deploy.memoryMb,
					readOnlyRootFilesystem: config.deploy.readOnlyRootFilesystem,
					volumes,
					tls: null,
					...gpusFor(dep, 0),
					...privateFor(config),
					...filesFor(config, env),
					...argsFor(config)
				});
			}
			continue;
		}

		for (let replica = 0; replica < config.deploy.replicas; replica++) {
			// spread replicas run on their own nodes
			if (replicaNode(dep, replica) !== nodeId) continue;
			containers.push({
				name: containerName(dep.id, replica),
				deploymentId: dep.id,
				serviceId: dep.serviceId,
				environmentId: dep.environmentId,
				replica,
				image,
				command: config.deploy.startCommand,
				env,
				network,
				aliases,
				restartPolicy: config.deploy.restartPolicy,
				port: config.networking.port,
				healthcheckPath: config.deploy.healthcheckPath,
				memoryMb: config.deploy.memoryMb,
				readOnlyRootFilesystem: config.deploy.readOnlyRootFilesystem,
				volumes,
				tls,
				...gpusFor(dep, replica),
				...privateFor(config),
				...(replica === 0 && !forwardedFrom(config, nodeId) ? portsFor(config) : {}),
				...filesFor(config, env),
				...argsFor(config),
				...(bucket ? { bucket } : {})
			});
			const host = certificateHost(config, hostnames.get(`${dep.serviceId}:${dep.environmentId}`));
			if (host) {
				certificates.set(host, [...(certificates.get(host) ?? []), containerName(dep.id, replica)]);
			}
		}

		// public traffic only ever goes to the live deployment, which is what makes swaps zero-downtime
		const live = dep.status === 'active' || dep.status === 'crashed';
		if (live && domain && config.networking.publicDomain && config.networking.port) {
			routes.push({
				host: domain,
				upstreams: [`${deploymentAlias(dep.id)}:${config.networking.port}`],
				network
			});
		}
		// the user's own domains, once their ownership is proven
		if (live && config.networking.port) {
			for (const custom of hostnames.get(`${dep.serviceId}:${dep.environmentId}`) ?? []) {
				if (custom.route === 'tunnel' && !servesTunnel) continue;
				if (custom.private && !gatesHere) continue;
				(custom.route === 'tunnel' ? tunnelRoutes : routes).push({
					host: custom.hostname,
					upstreams: [`${deploymentAlias(dep.id)}:${config.networking.port}`],
					network,
					custom: true,
					...(custom.private ? gate(custom.id) : {})
				});
			}
		}
	}

	// other nodes' services, over the mesh
	const self = db.select().from(node).where(eq(node.id, nodeId)).get();
	const spotNotice = spotNoticeFor(db, self);
	const members = meshMembers(db);
	const proxied = !!db
		.select({ port: serviceInstance.tcpPort })
		.from(serviceInstance)
		.where(isNotNull(serviceInstance.tcpPort))
		.limit(1)
		.get();
	const exports = members.length >= 2 || proxied ? meshExports(db) : [];
	const outside = members.length >= 2 ? outsidePorts(db) : [];
	// the connector's node relays tunnel traffic to services elsewhere, as an edge does
	const relays = (self?.edge ?? false) || servesTunnel;
	// self-hosted backup storage: reached from this node's relay, on its environment's network
	for (const network of backupNetworks(db, nodeId)) networks.add(network);
	// the image registry, when this node's agent and the one hosting it know it
	const host = registryHost(db);
	const mesh = planMesh(
		members,
		exports,
		{ id: nodeId, edge: relays, networks: [...networks] },
		self && host && knowsRegistry(self) && knowsRegistry(host) ? host.id : null,
		transferRoutes(db, nodeId),
		outside
	);
	const { portForwards, challenges } = planOutside(
		exports,
		outside,
		{ id: nodeId, edge: self?.edge ?? false },
		mesh
	);
	const registryNode = self ? registryFor(db, self, mesh) : null;
	const registry = registryNode ? desiredRegistry(db, secrets, self!, registryNode) : null;
	// what this node builds goes to the registry, for any node to pull
	if (registry) {
		for (const job of builds) {
			job.push = {
				repository: registryRepository(job.serviceId),
				tag: job.deploymentId,
				required: placedAfter.has(job.deploymentId)
			};
		}
	}
	if (mesh) {
		// links, the ingress and the mesh container meet on this network
		networks.add(meshNetworkName(nodeId));
		const ports = meshPorts(exports, outside);
		const forwarded = new Set(mesh.forwards.filter((f) => f.to === 'remote').map((f) => f.port));
		for (const e of exports) {
			const port = ports.get(`${e.environmentId}:${e.serviceId}`)!;
			if (!relays || e.nodeIds.includes(nodeId) || !forwarded.has(port)) continue;
			for (const { host, custom, tunnel, gate: gateId } of e.hosts) {
				// tunnel domains only ever go through the tunnel, and other domains never do
				if (tunnel ? !servesTunnel : !self?.edge) continue;
				if (gateId && !gatesHere) continue;
				(tunnel ? tunnelRoutes : routes).push({
					host,
					upstreams: [`${meshAlias(nodeId)}:${port}`],
					network: meshNetworkName(nodeId),
					...(custom ? { custom: true } : {}),
					...(gateId ? gate(gateId) : {})
				});
			}
		}
	}

	const transfers = transferJobs(db, secrets, nodeId);
	const document = {
		networks: [...networks].sort(),
		containers,
		builds,
		scans,
		deletedVolumes: [
			...new Set([...deletedVolumes(db, nodeId), ...staleCopies(db, nodeId)])
		].sort(),
		...backupJobs(db, nodeId),
		// only when there are some, so other installs' desired states don't change
		...(transfers.length ? { transfers } : {}),
		queries: pendingQueries(nodeId),
		bucketRequests: pendingBucketRequests(nodeId),
		mesh,
		tcpProxies: planTcpProxies(exports, { id: nodeId, edge: self?.edge ?? false }, mesh),
		// only when there are some, so other nodes' desired states don't change
		...(portForwards.length ? { portForwards } : {}),
		tunnel: desiredTunnel(db, secrets, nodeId),
		// only when there's one, so other installs' desired states don't change
		...(registry ? { registry } : {}),
		agentUpdate: pendingAgentUpdate(self?.agentUpdate ?? null),
		controlPlaneUpdate: pendingUpdate(db, nodeId),
		// only on spot machines, so other nodes' desired states don't change
		...(spotNotice ? { spotNotice } : {}),
		// likewise
		...(certificates.size
			? { certificates: [...certificates].map(([host, names]) => ({ host, containers: names })) }
			: {}),
		ingress: {
			httpPort: settings.ingressPort,
			tls: usesTls(settings),
			routes,
			// only when set, so other installs' desired states don't change
			...(settings.traffic?.trustedProxies.length
				? { trustedProxies: settings.traffic.trustedProxies }
				: {}),
			...(challenges.length ? { challenges } : {}),
			...(servesTunnel && tunnelRoutes.length
				? { tunnel: { port: TUNNEL_INGRESS_PORT, routes: tunnelRoutes } }
				: {})
		}
	};
	const revision = createHash('sha256').update(JSON.stringify(document)).digest('hex').slice(0, 16);
	return { revision, ...document };
}

/** A replica's GPUs, only when it has some, so other containers' spec hashes don't change. */
const gpusFor = (dep: { replicaGpus: string[][] | null }, replica: number) => {
	const gpus = dep.replicaGpus?.[replica];
	return gpus?.length ? { gpus } : {};
};

/**
 * A service's config files, with `${{ KEY }}` in their content replaced by
 * its own resolved variables; only when it has some, so other containers'
 * spec hashes don't change.
 */
const filesFor = (
	config: { deploy: { files?: { path: string; content: string }[] } },
	env: Record<string, string>
) => {
	const files = (config.deploy.files ?? []).map((f) => ({
		path: f.path,
		content: replaceReferences(f.content, (ref) => (ref.namespace ? undefined : env[ref.key]))
	}));
	return files.length ? { files } : {};
};

/** The image's arguments, when the service has some; others keep their spec hash. */
const argsFor = (config: { deploy: { args?: string[] } }) =>
	config.deploy.args?.length ? { args: config.deploy.args } : {};

/** Ports open to the internet, only when it has some; others keep their spec hash. */
const portsFor = (config: { networking: { publicPorts?: PublicPort[] } }) =>
	config.networking.publicPorts?.length ? { publicPorts: config.networking.publicPorts } : {};

/**
 * The private ranges a service may reach past containment, as plain blocks;
 * only when it has some, so other containers' spec hashes don't change.
 */
const privateFor = (config: { networking: { privateNetworks?: string[] } }) => {
	const ranges = (config.networking.privateNetworks ?? []).map((r) =>
		r.includes('/') ? r : `${r}/32`
	);
	return ranges.length ? { privateNetworks: ranges } : {};
};
