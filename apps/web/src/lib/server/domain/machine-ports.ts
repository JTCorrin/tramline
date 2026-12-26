import type { MachinePort } from '@tramline/adapter-sdk';
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Db, DbOrTx } from '../db/client';
import { deployment, node } from '../db/schema';
import type { Secrets } from '../crypto';
import { opensPublicPorts, setMachinePorts } from './adapters';
import { getAdapter } from '../adapters/registry';
import { forwardedFrom, publicPorts } from './public-ports';

/** How soon a provider that failed is asked again, doubling up to an hour. */
export const PORTS_RETRY_FIRST_MS = 60_000;
export const PORTS_RETRY_MAX_MS = 60 * 60_000;

/**
 * The public ports the services on a node open, as its provider's firewall
 * should let them through. A new version's ports open while it's being
 * deployed, next to those of the version it replaces, whose list of who may
 * connect gives way to the new one's (the node's own firewall does the same).
 */
export function wantedPorts(db: DbOrTx, nodeId: string): MachinePort[] {
	const ports = new Map<number, MachinePort>();
	const live = db
		.select({ config: deployment.config, runsOn: deployment.nodeId })
		.from(deployment)
		.where(
			and(
				isNotNull(deployment.nodeId),
				inArray(deployment.status, ['deploying', 'active', 'crashed'])
			)
		)
		.orderBy(asc(deployment.createdAt), asc(deployment.id))
		.all();
	for (const { config, runsOn } of live) {
		if ((forwardedFrom(config, runsOn) ?? runsOn) !== nodeId) continue;
		for (const { port, allow } of publicPorts(config)) {
			ports.set(port, { port, allow: [...new Set(allow)].sort() });
		}
	}
	return [...ports.values()].sort((a, b) => a.port - b.port);
}

/**
 * Opens and closes services' public ports in the firewall of each node's
 * provider, on machines Tramline created there. It asks only when something
 * changed since the provider last did as it was told, and keeps what went
 * wrong on the node for the person to see.
 */
export async function syncMachinePorts(db: Db, secrets: Secrets, now = Date.now()) {
	const rows = db.select().from(node).where(isNotNull(node.adapterAccountId)).all();
	for (const row of rows) {
		if (!opensPublicPorts(getAdapter(row.adapter))) continue;
		const wanted = wantedPorts(db, row.id);
		const last = row.machinePorts;
		// never asked for any: there's nothing to close
		if (!last && !wanted.length) continue;
		const key = JSON.stringify(wanted);
		const same = JSON.stringify(last?.ports) === key;
		if (same && !last?.error) continue;
		if (same && now < last!.retryAt) continue;

		let error: string | null = null;
		try {
			await setMachinePorts({ db, secrets }, row, wanted);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
			if (error !== last?.error) {
				console.error(`[machine-ports] ${row.name}: ${error}`);
			}
		}
		const failures = error ? (same ? (last?.failures ?? 0) : 0) + 1 : 0;
		db.update(node)
			.set({
				machinePorts: {
					ports: wanted,
					error,
					failures,
					retryAt: error
						? now + Math.min(PORTS_RETRY_FIRST_MS * 2 ** (failures - 1), PORTS_RETRY_MAX_MS)
						: 0
				}
			})
			.where(eq(node.id, row.id))
			.run();
	}
}
