import { and, asc, eq, max } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { customDomain, deployment } from '../db/schema';

/**
 * The address the public reaches each service at in an environment, for
 * `TRAMLINE_PUBLIC_DOMAIN`: its first verified custom domain (through the
 * tunnel or DNS you manage), which is how people actually reach it. A service
 * without one keeps the domain Tramline generated for it.
 *
 * `deployed` is what its last deploy used: a domain verified since then isn't
 * in its containers yet, so it shows as a change to deploy.
 */
export function publicHosts(db: DbOrTx, environmentId: string) {
	const lastDeploy = new Map(
		db
			.select({ serviceId: deployment.serviceId, at: max(deployment.createdAt) })
			.from(deployment)
			.where(eq(deployment.environmentId, environmentId))
			.groupBy(deployment.serviceId)
			.all()
			.map((row) => [row.serviceId, row.at])
	);
	const current = new Map<string, string>();
	const deployed = new Map<string, string>();
	for (const row of db
		.select({
			serviceId: customDomain.serviceId,
			hostname: customDomain.hostname,
			verifiedAt: customDomain.verifiedAt
		})
		.from(customDomain)
		.where(and(eq(customDomain.environmentId, environmentId), eq(customDomain.status, 'verified')))
		.orderBy(asc(customDomain.verifiedAt), asc(customDomain.hostname))
		.all()) {
		if (!current.has(row.serviceId)) current.set(row.serviceId, row.hostname);
		const at = lastDeploy.get(row.serviceId);
		const before = at && row.verifiedAt && row.verifiedAt.getTime() <= new Date(at).getTime();
		if (before && !deployed.has(row.serviceId)) deployed.set(row.serviceId, row.hostname);
	}
	return { current, deployed };
}
