import { and, desc, eq, inArray } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { cronRun, type deployment } from '../db/schema';
import { startRun } from './cron';
import type { Transition } from './reconciler/schedule';

type DeploymentRow = typeof deployment.$inferSelect;
type RunRow = typeof cronRun.$inferSelect;

export const PRE_DEPLOY_RUNNING = 'Running the pre-deploy command';
export const PRE_DEPLOY_WAITING =
	'Waiting for the deploy before it to finish its pre-deploy command';

export const hasPreDeploy = (dep: Pick<DeploymentRow, 'config'>) =>
	!!dep.config.deploy.preDeployCommand;

/** Each deployment's latest pre-deploy run. */
export function preDeployRuns(
	db: DbOrTx,
	deployments: Pick<DeploymentRow, 'id' | 'status' | 'config'>[]
) {
	const ids = deployments
		.filter((d) => d.status === 'deploying' && hasPreDeploy(d))
		.map((d) => d.id);
	const latest = new Map<string, RunRow>();
	if (!ids.length) return latest;
	const rows = db
		.select()
		.from(cronRun)
		.where(and(inArray(cronRun.deploymentId, ids), eq(cronRun.trigger, 'predeploy')))
		.orderBy(desc(cronRun.scheduledFor), desc(cronRun.id))
		.all();
	for (const run of rows) if (!latest.has(run.deploymentId)) latest.set(run.deploymentId, run);
	return latest;
}

/**
 * Deployments whose pre-deploy command hasn't succeeded yet: none of their
 * replicas start, and the version they replace keeps running (and its volume).
 */
export function preparing(
	deployments: Pick<DeploymentRow, 'id' | 'status' | 'config'>[],
	runs: Map<string, RunRow>
) {
	return new Set(
		deployments
			.filter(
				(d) => d.status === 'deploying' && hasPreDeploy(d) && runs.get(d.id)?.status !== 'succeeded'
			)
			.map((d) => d.id)
	);
}

/**
 * A deploy with a pre-deploy command, before its replicas start: runs the
 * command once, waits for it, and fails the deploy if it does. Null once it
 * has succeeded, so the deploy carries on.
 */
export function preDeploy(
	db: DbOrTx,
	dataDir: string,
	dep: DeploymentRow,
	run: RunRow | undefined,
	now: number,
	/** Another deploy of the service is running its command: two never run at once. */
	busy = false
): Transition | null {
	if (!hasPreDeploy(dep)) return null;
	if (!run && busy) return { message: PRE_DEPLOY_WAITING };
	if (!run) {
		startRun(db, dataDir, dep, 'predeploy', new Date(now));
		return { message: PRE_DEPLOY_RUNNING };
	}
	if (run.status === 'running') return { message: PRE_DEPLOY_RUNNING };
	if (run.status === 'succeeded') {
		// the deploy's own time limit counts from when the command finished
		const finished = run.finishedAt ?? new Date(now);
		if (!dep.startedAt || dep.startedAt < finished) {
			return { message: 'Starting', startedAt: finished };
		}
		return null;
	}
	const why = run.exitCode !== null ? `exit code ${run.exitCode}` : (run.error ?? 'it didn’t run');
	return {
		status: 'failed',
		message: `The pre-deploy command failed (${why})`,
		log: 'Not deployed: the version before keeps running'
	};
}
