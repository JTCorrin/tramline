import { and, eq, inArray, ne } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { deployment, service } from '../../db/schema';
import { publish } from '../../events';
import { isCron } from '../cron';
import { registryImage } from '../image-registry';
import type { BuildRow, ContainerRow, DeploymentRow, Transition } from './schedule';

/** A replica must stay up this long before a deployment without a healthcheck counts as live. */
export const STABLE_AFTER_MS = 3_000;
/** Give up on a deployment that hasn't gone live after this long. */
export const DEPLOY_TIMEOUT_MS = 10 * 60_000;
/** Give up on a build that hasn't finished after this long. */
export const BUILD_TIMEOUT_MS = 30 * 60_000;
/** Restarts tolerated while deploying before it counts as failed. */
export const STARTUP_RESTARTS = 3;
/**
 * A service that starts after others (`deploy.dependsOn`) may crash-loop this
 * long while they finish starting (a database setting itself up, say) before
 * it counts as failed.
 */
export const STARTUP_GRACE_MS = 3 * 60_000;

export function building(
	dep: DeploymentRow,
	report: BuildRow | undefined,
	now: number
): Transition {
	const pulled = dep.config.source?.type === 'image';
	const stage = pulled ? 'Scan' : 'Build';
	if (report?.state === 'succeeded' && report.image && dep.placeAfterBuild && !pulled) {
		// built away from where it runs: it's placed once its image is in the registry
		if (!registryImage(report.image)) {
			const message =
				"The image didn't reach the image registry, so only the node that built it has it";
			return { status: 'failed', message, set: { commit: report.commit }, log: message };
		}
		return {
			status: 'queued',
			nodeId: null,
			replicaNodes: null,
			message: 'Waiting for a node',
			set: { image: report.image, commit: report.commit, scan: report.scan },
			log: `Build succeeded${report.commit ? ` (${report.commit.slice(0, 7)})` : ''}; placing it`
		};
	}
	if (report?.state === 'succeeded' && report.image) {
		return {
			status: 'deploying',
			startedAt: new Date(now),
			message: 'Starting',
			set: {
				image: report.image,
				commit: report.commit,
				scan: report.scan,
				// a scanned registry image runs by the digest that was scanned
				...(pulled && report.image.includes('@') ? { resolvedImage: report.image } : {})
			},
			log: pulled
				? `Scanned ${report.image}`
				: `Build succeeded${report.commit ? ` (${report.commit.slice(0, 7)})` : ''}`
		};
	}
	if (report?.state === 'failed') {
		const message = report.error ?? `${stage} failed`;
		// keep the commit so polling doesn't rebuild the same broken commit
		return {
			status: 'failed',
			message,
			set: { commit: report.commit, scan: report.scan },
			log: `${stage} failed: ${message}`
		};
	}
	if (now - (dep.startedAt ?? dep.createdAt).getTime() > BUILD_TIMEOUT_MS) {
		return {
			status: 'failed',
			message: pulled ? 'Timed out scanning' : 'Timed out building',
			log: `${stage} timed out`
		};
	}
	if (pulled) return { message: 'Scanning image' };
	return { message: report ? 'Building' : 'Waiting for the builder' };
}

/** Records the digest an image deployment actually runs, so rollbacks reuse that exact image. */
export function pin(dep: DeploymentRow, replicas: ContainerRow[]): Transition['set'] {
	if (dep.resolvedImage || dep.config.source?.type !== 'image') return undefined;
	const digest = replicas.find((c) => c.imageDigest)?.imageDigest;
	return digest ? { resolvedImage: digest } : undefined;
}

/** A volume service's new deployment waits for the old one's containers to stop. */
export function waitForPrevious(dep: DeploymentRow, now: number): Transition {
	if (now - (dep.startedAt ?? dep.createdAt).getTime() > DEPLOY_TIMEOUT_MS) {
		const message = 'Timed out waiting for the previous deployment to stop';
		return { status: 'failed', message, log: message };
	}
	return { message: 'Waiting for the previous deployment to stop' };
}

export function progress(dep: DeploymentRow, replicas: ContainerRow[], now: number): Transition {
	// a cron service has no long-running container: it is live once its schedule is armed
	if (isCron(dep)) return { status: 'active', message: null, log: 'Running on its schedule' };
	const wanted = dep.config.deploy.replicas;
	const failed = replicas.find((c) => c.state === 'error');
	if (failed) return { status: 'failed', message: failed.error, log: `Failed: ${failed.error}` };

	// one that starts after others gets a few minutes of restarts while they finish starting
	const grace =
		!!dep.config.deploy.dependsOn?.length &&
		now - (dep.startedAt ?? dep.createdAt).getTime() < STARTUP_GRACE_MS;
	const exited = replicas.find(
		(c) =>
			(c.state === 'exited' && dep.config.deploy.restartPolicy === 'never') ||
			(c.restartCount >= STARTUP_RESTARTS && !grace)
	);
	if (exited) {
		const message = `Crashed during startup (exit code ${exited.exitCode ?? 'unknown'})`;
		return { status: 'failed', message, log: message };
	}

	const healthcheck = dep.config.deploy.healthcheckPath;
	const ready = replicas.filter(
		(c) =>
			c.state === 'running' &&
			(healthcheck
				? c.healthy === true
				: c.startedAt !== null && now - c.startedAt.getTime() >= STABLE_AFTER_MS)
	);
	if (ready.length >= wanted) return { status: 'active', message: null, log: 'Deployment is live' };

	if (now - (dep.startedAt ?? dep.createdAt).getTime() > DEPLOY_TIMEOUT_MS) {
		return {
			status: 'failed',
			message: 'Timed out waiting for the deployment to become healthy',
			log: 'Timed out'
		};
	}
	if (replicas.length < wanted || replicas.some((c) => c.state === 'pulling')) {
		return { message: 'Pulling image' };
	}
	if (grace && replicas.some((c) => c.restartCount >= STARTUP_RESTARTS)) {
		return {
			message: `Restarting while ${dep.config.deploy.dependsOn!.join(', ')} ${dep.config.deploy.dependsOn!.length === 1 ? 'finishes' : 'finish'} starting`
		};
	}
	if (healthcheck && replicas.some((c) => c.state === 'running')) {
		return { message: `Waiting for ${healthcheck} to return 200` };
	}
	return { message: 'Starting' };
}

export function health(dep: DeploymentRow, replicas: ContainerRow[]): Transition {
	// runs come and go; how each went is recorded on the run
	if (isCron(dep)) return { message: dep.message };
	const running = replicas.filter((c) => c.state === 'running');
	if (dep.status === 'active' && replicas.length && !running.length) {
		const last = replicas[0]!;
		const message = `Crashed (exit code ${last.exitCode ?? 'unknown'})`;
		return { status: 'crashed', message, log: message };
	}
	if (dep.status === 'crashed' && running.length >= dep.config.deploy.replicas) {
		return { status: 'active', message: null, log: 'Recovered' };
	}
	return { message: dep.message };
}

export function supersede(
	db: Db,
	dep: DeploymentRow,
	apply: (dep: DeploymentRow, t: Transition) => void
) {
	const previous = db
		.select()
		.from(deployment)
		.where(
			and(
				eq(deployment.serviceId, dep.serviceId),
				eq(deployment.environmentId, dep.environmentId),
				ne(deployment.id, dep.id),
				inArray(deployment.status, ['queued', 'building', 'deploying', 'active', 'crashed'])
			)
		)
		.all()
		// only older deployments; a newer one keeps going
		.filter((other) => other.createdAt <= dep.createdAt);
	for (const other of previous) {
		apply(other, {
			status: 'removed',
			message: `Replaced by ${dep.id}`,
			log: `Replaced by ${dep.id}`
		});
	}
}

export function announce(db: Db, rows: DeploymentRow[]) {
	const serviceIds = [...new Set(rows.map((r) => r.serviceId))];
	const projects = db
		.select({ id: service.id, projectId: service.projectId })
		.from(service)
		.where(inArray(service.id, serviceIds))
		.all();
	for (const { projectId } of new Map(projects.map((p) => [p.projectId, p])).values()) {
		publish({ type: 'deployments', projectId });
	}
}
