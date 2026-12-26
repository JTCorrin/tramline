import {
	DEFAULT_SERVICE_CONFIG,
	mergeConfig,
	type PublicPort,
	type ServiceConfig
} from '@tramline/contracts';
import { eq, isNotNull } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { container, deployment, environment, node, service, serviceInstance } from '../db/schema';
import type { PlatformSettings } from '../settings';

type Instance = { serviceId: string; environmentId: string };
export type InstanceConfig = Instance & { config: ServiceConfig };

const key = (i: Instance) => `${i.serviceId}:${i.environmentId}`;

export const publicPorts = (config: Pick<ServiceConfig, 'networking'>): PublicPort[] =>
	config.networking.publicPorts ?? [];

/** The other machine a service's ports open on, when they don't open where it runs (`runsOn`). */
export function forwardedFrom(
	config: Pick<ServiceConfig, 'networking'>,
	runsOn: string | null
): string | null {
	const front = config.networking.publicPortsNode ?? null;
	return front && front !== runsOn && publicPorts(config).length ? front : null;
}

/** The machine a service's public ports open on, given the one it runs on. */
const opensOn = (config: Pick<ServiceConfig, 'networking'>, runsOn: string | null) =>
	forwardedFrom(config, runsOn) ?? runsOn;

/** Ports this install uses on its machines, on top of the reserved ones everywhere. */
function ownPorts(settings: PlatformSettings) {
	const own = new Map([[settings.ingressPort, 'public domains']]);
	const url = settings.publicUrl ? new URL(settings.publicUrl) : null;
	if (url?.port) own.set(Number(url.port), 'Tramline');
	return own;
}

/**
 * The ports a service can't open on a node, and why: Tramline uses them, or
 * another service opens them there. `pending` are configs about to be applied,
 * which count instead of what those services run now.
 */
export function takenPorts(
	db: DbOrTx,
	settings: PlatformSettings,
	nodeId: string,
	instance: Instance,
	ports: PublicPort[],
	pending: InstanceConfig[] = []
): string[] {
	if (!ports.length) return [];
	const next = new Map(pending.map((p) => [key(p), p.config]));
	const taken = ownPorts(settings);
	const rows = db
		.select({
			serviceId: serviceInstance.serviceId,
			environmentId: serviceInstance.environmentId,
			config: serviceInstance.config,
			service: service.name,
			environment: environment.name
		})
		.from(serviceInstance)
		.innerJoin(service, eq(service.id, serviceInstance.serviceId))
		.innerJoin(environment, eq(environment.id, serviceInstance.environmentId))
		.where(pending.length ? undefined : isNotNull(serviceInstance.config))
		.all();
	for (const row of rows) {
		if (key(row) === key(instance)) continue;
		const config =
			next.get(key(row)) ?? (row.config ? mergeConfig(DEFAULT_SERVICE_CONFIG, row.config) : null);
		if (!config || opensOn(config, config.deploy.node) !== nodeId) continue;
		for (const p of publicPorts(config)) taken.set(p.port, `${row.service} in ${row.environment}`);
	}
	const name = db.select({ name: node.name }).from(node).where(eq(node.id, nodeId)).get()?.name;
	return ports
		.filter((p) => taken.has(p.port))
		.map((p) => `Port ${p.port} on ${name ?? 'that node'} is used by ${taken.get(p.port)}`);
}

/**
 * Another service's deployment still holding one of these ports on a node:
 * placed there, or stopped with its container not gone yet. Starting now
 * would fail, as Docker gives a port to one container at a time.
 */
export function portHolder(
	db: DbOrTx,
	nodeId: string,
	dep: Instance & { config: ServiceConfig },
	placed: (Instance & { nodeId: string | null; config: ServiceConfig })[]
): { port: number; service: string } | null {
	const wanted = new Set(publicPorts(dep.config).map((p) => p.port));
	if (!wanted.size) return null;
	const leaving = db
		.selectDistinct({
			serviceId: deployment.serviceId,
			environmentId: deployment.environmentId,
			nodeId: container.nodeId,
			config: deployment.config
		})
		.from(container)
		.innerJoin(deployment, eq(deployment.id, container.deploymentId))
		.where(eq(container.nodeId, nodeId))
		.all();
	for (const other of [...placed, ...leaving]) {
		if (opensOn(other.config, other.nodeId) !== nodeId || key(other) === key(dep)) continue;
		const held = publicPorts(other.config).find((p) => wanted.has(p.port));
		if (!held) continue;
		const name = db
			.select({ name: service.name })
			.from(service)
			.where(eq(service.id, other.serviceId))
			.get()?.name;
		return { port: held.port, service: name ?? 'another service' };
	}
	return null;
}

/** Why a service's public ports can't be deployed as they're set, or null. */
export function publicPortProblem(
	db: DbOrTx,
	settings: PlatformSettings,
	own: InstanceConfig & { kind: string },
	pending: InstanceConfig[]
): string | null {
	const ports = publicPorts(own.config);
	if (!ports.length) return null;
	// they'd be open without the TLS that Postgres's TCP proxy insists on
	if (own.kind === 'database') {
		return "a database can't have public ports. Postgres has a TCP proxy, which only lets in encrypted connections";
	}
	if (own.kind === 'bucket') return "a bucket can't have public ports";
	const { node: nodeId, replicas, cronSchedule } = own.config.deploy;
	if (cronSchedule) return "a service that runs on a schedule can't have public ports";
	if (replicas > 1) return 'a service with public ports runs a single replica';
	// the machine is the address people connect to, so it's a choice, never the scheduler's
	if (!nodeId) return 'choose the machine its public ports open on (Settings → Networking)';
	const front = forwardedFrom(own.config, nodeId);
	if (front && !db.select({ id: node.id }).from(node).where(eq(node.id, front)).get()) {
		return 'the machine its public ports open on is gone: choose another (Settings → Networking)';
	}
	const headers = front ? undefined : ports.find((p) => p.proxyProtocol);
	if (headers) {
		return `port ${headers.port} is set to pass on client addresses, which only a port that opens on another machine does. Add it again without that`;
	}
	return takenPorts(db, settings, front ?? nodeId, own, ports, pending)[0] ?? null;
}
