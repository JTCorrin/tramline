import { and, asc, desc, eq } from 'drizzle-orm';
import type { Secrets } from '../crypto';
import type { DbOrTx } from '../db/client';
import { customDomain, deployment } from '../db/schema';

/**
 * The address the public reaches each service at in an environment, for
 * `TRAMLINE_PUBLIC_DOMAIN`: its first verified custom domain (through the
 * tunnel or DNS you manage), which is how people actually reach it. A service
 * without one keeps the domain Tramline generated for it.
 *
 * `deployed` is the value its latest deployment actually runs with (read from
 * that deployment, not guessed from timestamps), so a domain verified since
 * shows as a change to deploy. Only services with a custom domain are read.
 */
export function publicHosts(db: DbOrTx, secrets: Pick<Secrets, 'decrypt'>, environmentId: string) {
	const current = new Map<string, string>();
	for (const row of db
		.select({ serviceId: customDomain.serviceId, hostname: customDomain.hostname })
		.from(customDomain)
		.where(
			and(
				eq(customDomain.environmentId, environmentId),
				eq(customDomain.status, 'verified'),
				eq(customDomain.private, false)
			)
		)
		.orderBy(asc(customDomain.verifiedAt), asc(customDomain.hostname))
		.all()) {
		if (!current.has(row.serviceId)) current.set(row.serviceId, row.hostname);
	}
	const deployed = new Map<string, string>();
	for (const serviceId of current.keys()) {
		const latest = db
			.select({ variables: deployment.variables })
			.from(deployment)
			.where(and(eq(deployment.serviceId, serviceId), eq(deployment.environmentId, environmentId)))
			.orderBy(desc(deployment.createdAt), desc(deployment.id))
			.get();
		if (!latest?.variables) continue;
		try {
			const host = (JSON.parse(secrets.decrypt(latest.variables)) as Record<string, string>)
				.TRAMLINE_PUBLIC_DOMAIN;
			if (host) deployed.set(serviceId, host);
		} catch {
			// unreadable: treat it as the generated domain, so a deploy writes it again
		}
	}
	return { current, deployed };
}
