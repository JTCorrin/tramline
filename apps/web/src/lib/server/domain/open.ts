import type { OpenedService } from '@tramline/contracts';
import { and, eq, gt, lte } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from '../api/errors';
import type { Secrets } from '../crypto';
import type { DbOrTx } from '../db/client';
import { customDomain, member, node, openKey, project, service } from '../db/schema';
import { newId } from '../ids';
import { notifyNodes } from '../nodes/bus';
import { nodeStatus } from '../nodes/registry';
import { publicUrl } from '../settings';
import { requireInstance } from './access';
import { generatedName } from './changes';
import type { Ctx } from './context';
import { createTunnelRecord, reconcileTunnel, tunnelRow } from './public-access';
import * as services from './services';

/** How long a key from one click on Open lets its holder in. */
export const OPEN_KEY_MS = 12 * 60 * 60_000;
/** The path on a private address that turns a key into a cookie (the agent serves it). */
export const OPEN_PATH = '/.tramline/open';
/** How long Open waits for an address through the tunnel to answer before handing it out. */
export const TUNNEL_READY_MS = 30_000;

/** Whether a name resolves at its zone's own nameservers, asking no other resolver about it. */
export type ZoneLookup = (hostname: string, zone: string) => Promise<boolean>;

export interface OpenOptions {
	fetcher?: typeof fetch;
	lookup?: ZoneLookup;
	/** How long to wait for an address through the tunnel to answer, and how often to look. */
	readyMs?: number;
	pollMs?: number;
}

const hasFeature = (row: { info: { features?: string[] } | null }, feature: string) =>
	!!row.info?.features?.includes(feature);

/**
 * Opens a service for the signed-in person: makes the service's private
 * address the first time (through the Cloudflare tunnel when there is one,
 * else under the base domain), and a key of their own for it. The edge lets
 * in only requests with a key, so a service without a login of its own
 * (Studio, an admin panel) is safe there.
 */
export async function open(
	ctx: Ctx,
	serviceId: string,
	environmentId: string,
	{
		fetcher,
		lookup = atZoneNameservers,
		readyMs = TUNNEL_READY_MS,
		pollMs = 1_000
	}: OpenOptions = {}
): Promise<OpenedService> {
	const { service: svc } = requireInstance(ctx, serviceId, environmentId);
	const config = services.getConfig(ctx, serviceId, environmentId);
	if (!(config.applied ?? config.effective).networking.port) {
		throw new AppError(
			'validation_failed',
			`${svc.name} has no port to open. Set one under Settings → Networking, and deploy.`
		);
	}
	const address = await privateAddress(ctx, svc.name, serviceId, environmentId, fetcher);

	const key = randomBytes(32).toString('hex');
	const now = Date.now();
	const expiresAt = new Date(now + OPEN_KEY_MS);
	ctx.db.transaction((tx) => {
		tx.delete(openKey)
			.where(and(eq(openKey.domainId, address.id), lte(openKey.expiresAt, new Date(now))))
			.run();
		tx.insert(openKey)
			.values({
				id: newId('openKey'),
				domainId: address.id,
				userId: ctx.userId,
				key: ctx.secrets.encrypt(key),
				expiresAt
			})
			.run();
	});
	notifyNodes();
	const origin =
		address.route === 'tunnel'
			? `https://${address.hostname}`
			: publicUrl(ctx.settings, address.hostname);
	// through the tunnel, DNS, Cloudflare and its connector can all learn of a new address a
	// moment late, and they don't answer in a way that retries: wait until the edge itself
	// serves the address. (Under the base domain only the edge can lag, and its page waits.)
	if (address.route === 'tunnel') {
		const zone = tunnelRow(ctx.db)!.zoneName;
		await untilServed(address.hostname, zone, `${origin}${OPEN_PATH}`, {
			fetcher: fetcher ?? fetch,
			lookup,
			readyMs,
			pollMs
		});
	}
	return {
		url: `${origin}${OPEN_PATH}#${key}`,
		hostname: address.hostname,
		expiresAt: expiresAt.toISOString()
	};
}

/**
 * Waits until the address's own Open page answers, which only the edge
 * serving its route does (anywhere else answers 404). Gives up quietly: the
 * page the browser lands on then looks again by itself.
 *
 * First, until the zone's own nameservers have the name: asking any other
 * resolver sooner would leave it caching that the name doesn't exist (for
 * half an hour at Cloudflare), for everyone who uses it. If they never have it
 * in time, nothing else is asked about it at all.
 */
async function untilServed(
	hostname: string,
	zone: string,
	url: string,
	{
		fetcher,
		lookup,
		readyMs,
		pollMs
	}: { fetcher: typeof fetch; lookup: ZoneLookup; readyMs: number; pollMs: number }
) {
	const deadline = Date.now() + readyMs;
	const later = async () => {
		if (Date.now() + pollMs > deadline) return false;
		await sleep(pollMs);
		return true;
	};
	while (!(await lookup(hostname, zone).catch(() => false))) {
		if (!(await later())) return false;
	}
	for (;;) {
		try {
			const response = await fetcher(url, {
				redirect: 'manual',
				signal: AbortSignal.timeout(5_000)
			});
			await response.body?.cancel();
			if (response.status === 200) return true;
		} catch {
			// not reachable yet
		}
		if (!(await later())) return false;
	}
}

/** Looks a name up at its zone's own nameservers, found through the usual resolver (the zone exists). */
export async function atZoneNameservers(hostname: string, zone: string) {
	const usual = new Resolver({ timeout: 3_000, tries: 1 });
	const nameservers = await usual.resolveNs(zone).catch(() => [] as string[]);
	const addresses = (
		await Promise.all(nameservers.map((ns) => usual.resolve4(ns).catch(() => [] as string[])))
	).flat();
	if (!addresses.length) return false;
	const direct = new Resolver({ timeout: 3_000, tries: 1 });
	direct.setServers(addresses);
	// a proxied record answers with Cloudflare's addresses; an unproxied one may be a CNAME
	const found = await direct.resolve4(hostname).then(
		(a) => a.length > 0,
		() =>
			direct.resolveCname(hostname).then(
				(c) => c.length > 0,
				() => false
			)
	);
	return found;
}

/** The service's private address, made the first time it's opened. */
async function privateAddress(
	ctx: Ctx,
	serviceName: string,
	serviceId: string,
	environmentId: string,
	fetcher?: typeof fetch
) {
	const tunnel = tunnelRow(ctx.db);
	const existing = ctx.db
		.select()
		.from(customDomain)
		.where(
			and(
				eq(customDomain.serviceId, serviceId),
				eq(customDomain.environmentId, environmentId),
				eq(customDomain.private, true)
			)
		)
		.get();
	// one made through a tunnel that has since gone is made again
	if (existing && (existing.route !== 'tunnel' || tunnel?.nodeId)) {
		requireGatingEdge(ctx.db, existing.route);
		return existing;
	}
	if (existing) ctx.db.delete(customDomain).where(eq(customDomain.id, existing.id)).run();

	const route = tunnel?.nodeId ? 'tunnel' : 'direct';
	requireGatingEdge(ctx.db, route);
	const hostname = freeName(
		ctx.db,
		serviceName,
		route === 'tunnel' ? tunnel!.zoneName : ctx.settings.baseDomain
	);
	if (route === 'tunnel') await createTunnelRecord(ctx.db, ctx.secrets, tunnel!, hostname, fetcher);
	const row = ctx.db
		.insert(customDomain)
		.values({
			id: newId('domain'),
			serviceId,
			environmentId,
			hostname,
			token: randomBytes(16).toString('hex'),
			status: 'verified',
			route,
			private: true,
			checkedAt: new Date(),
			verifiedAt: new Date()
		})
		.returning()
		.get();
	if (route === 'tunnel') {
		// the tunnel's routes now list it; if Cloudflare fails, the record goes with the next reconcile
		try {
			await reconcileTunnel(ctx.db, ctx.secrets, { fetcher, changed: true });
		} catch (error) {
			ctx.db.delete(customDomain).where(eq(customDomain.id, row.id)).run();
			await reconcileTunnel(ctx.db, ctx.secrets, { fetcher, changed: true }).catch(() => {});
			throw error;
		}
	}
	return row;
}

/** A generated name nothing else has. */
function freeName(db: DbOrTx, serviceName: string, parent: string) {
	for (;;) {
		const hostname = generatedName(serviceName, parent);
		const taken = db
			.select({ id: customDomain.id })
			.from(customDomain)
			.where(eq(customDomain.hostname, hostname))
			.get();
		if (!taken) return hostname;
	}
}

/**
 * Refuses when no node that would serve the address can keep it private: an
 * agent from before private routes would serve it to anyone, so it never gets
 * one, and the address would answer nothing.
 */
function requireGatingEdge(db: DbOrTx, route: 'direct' | 'tunnel') {
	if (route === 'tunnel') {
		const connector = db
			.select()
			.from(node)
			.where(eq(node.id, tunnelRow(db)!.nodeId!))
			.get();
		if (!connector || !hasFeature(connector, 'private-routes')) {
			const name = connector?.name ?? 'the node running the tunnel connector';
			throw new AppError(
				'conflict',
				`To open private services, update the agent on ${name}, which runs the tunnel's connector.`
			);
		}
		return;
	}
	const edges = db
		.select()
		.from(node)
		.where(eq(node.edge, true))
		.all()
		.filter((n) => nodeStatus(n) !== 'offline');
	if (!edges.some((n) => hasFeature(n, 'private-routes'))) {
		throw new AppError(
			'conflict',
			edges.length
				? `To open private services, update the agent on ${edges.map((n) => n.name).join(', ')}.`
				: 'Private services open through an edge node or the Cloudflare tunnel, and neither is online.'
		);
	}
}

/**
 * The keys each private address lets in now, by its domain's ID: unexpired,
 * and only those of people still in the organization the service belongs to.
 */
export function openGates(db: DbOrTx, secrets: Secrets, now = new Date()) {
	const rows = db
		.select({ domainId: openKey.domainId, key: openKey.key })
		.from(openKey)
		.innerJoin(customDomain, eq(customDomain.id, openKey.domainId))
		.innerJoin(service, eq(service.id, customDomain.serviceId))
		.innerJoin(project, eq(project.id, service.projectId))
		.innerJoin(
			member,
			and(eq(member.userId, openKey.userId), eq(member.organizationId, project.organizationId))
		)
		.where(gt(openKey.expiresAt, now))
		.orderBy(openKey.domainId, openKey.id)
		.all();
	const gates = new Map<string, string[]>();
	for (const row of rows) {
		const keys = gates.get(row.domainId) ?? [];
		keys.push(secrets.decrypt(row.key));
		gates.set(row.domainId, keys);
	}
	return gates;
}
