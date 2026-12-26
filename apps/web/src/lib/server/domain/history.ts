import { and, desc, eq, inArray, isNotNull, lt, ne, notInArray, sql } from 'drizzle-orm';
import { KEEP_MS, HOUR } from '../metrics/store';
import type { DbOrTx } from '../db/client';
import { build, container, cronRun, deployment, serviceMove } from '../db/schema';

/** The newest deployments kept of each service in each environment: what its Deployments tab lists. */
export const KEEP_DEPLOYMENTS = 50;
/** The newest runs kept of each cron deployment, for scheduled ones and ones started by hand. */
export const KEEP_RUNS = 100;
/** An older deployment stays this long after it stopped, since its metrics go with it. */
export const KEEP_DEPLOYMENTS_MS = KEEP_MS[HOUR]!;

/** At most this many rows go at a time, so a long history doesn't hold everything else up. */
const BATCH = { runs: 2_000, deployments: 100 };

/**
 * Forgets runs and deployments nobody will look at again, a batch at a time.
 * Run every minute; it catches up on a long history over a few.
 */
export function pruneHistory(db: DbOrTx, now = Date.now()) {
	const runs = pruneRuns(db);
	// deleting a deployment deletes its runs, so those go first, in batches of their own
	const deployments = runs < BATCH.runs ? pruneDeployments(db, now) : 0;
	return { runs, deployments };
}

function pruneRuns(db: DbOrTx) {
	let left = BATCH.runs;
	const long = db
		.select({ deploymentId: cronRun.deploymentId, trigger: cronRun.trigger })
		.from(cronRun)
		// a deployment is only as ready as its pre-deploy run says, and has one
		.where(ne(cronRun.trigger, 'predeploy'))
		.groupBy(cronRun.deploymentId, cronRun.trigger)
		.having(sql`count(*) > ${KEEP_RUNS}`)
		.all();
	for (const { deploymentId, trigger } of long) {
		if (left <= 0) break;
		const old = db
			.select({ id: cronRun.id })
			.from(cronRun)
			.where(and(eq(cronRun.deploymentId, deploymentId), eq(cronRun.trigger, trigger)))
			.orderBy(desc(cronRun.scheduledFor), desc(cronRun.id))
			.limit(left)
			.offset(KEEP_RUNS);
		left -= db
			.delete(cronRun)
			.where(and(inArray(cronRun.id, old), ne(cronRun.status, 'running')))
			.run().changes;
	}
	return BATCH.runs - left;
}

function pruneDeployments(db: DbOrTx, now: number) {
	let left = BATCH.deployments;
	const long = db
		.select({ serviceId: deployment.serviceId, environmentId: deployment.environmentId })
		.from(deployment)
		.groupBy(deployment.environmentId, deployment.serviceId)
		.having(sql`count(*) > ${KEEP_DEPLOYMENTS}`)
		.all();
	for (const { serviceId, environmentId } of long) {
		if (left <= 0) break;
		const its = and(
			eq(deployment.serviceId, serviceId),
			eq(deployment.environmentId, environmentId)
		);
		const newest = db
			.select({ id: deployment.id })
			.from(deployment)
			.where(its)
			.orderBy(desc(deployment.createdAt), desc(deployment.id))
			.limit(KEEP_DEPLOYMENTS);
		// after many failed deploys, the last image that ran is still there to go back to
		const ran = db
			.select({ id: deployment.id })
			.from(deployment)
			.where(and(its, eq(deployment.status, 'removed'), isNotNull(ranImage)))
			.orderBy(desc(deployment.createdAt), desc(deployment.id))
			.limit(1);
		const old = db
			.select({ id: deployment.id })
			.from(deployment)
			.where(
				and(
					its,
					inArray(deployment.status, ['failed', 'removed']),
					lt(deployment.updatedAt, new Date(now - KEEP_DEPLOYMENTS_MS)),
					notInArray(deployment.id, newest),
					notInArray(deployment.id, ran),
					// a node still reports something of it, which holds back what replaces it
					notInArray(deployment.id, db.select({ id: container.deploymentId }).from(container)),
					notInArray(deployment.id, db.select({ id: build.deploymentId }).from(build)),
					// a move that's under way goes back to it if it fails
					notInArray(
						deployment.id,
						db
							.select({ id: serviceMove.sourceDeploymentId })
							.from(serviceMove)
							.where(
								and(
									isNotNull(serviceMove.sourceDeploymentId),
									inArray(serviceMove.status, ['copying', 'switching'])
								)
							)
					)
				)
			)
			.limit(left);
		left -= db.delete(deployment).where(inArray(deployment.id, old)).run().changes;
	}
	return BATCH.deployments - left;
}

/** The image a deployment ran: the digest it was pulled as, or the one built for it. */
const ranImage = sql`coalesce(${deployment.resolvedImage}, ${deployment.image})`;
