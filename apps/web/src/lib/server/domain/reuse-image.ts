import type { ServiceConfig } from '@tramline/contracts';
import { and, desc, eq } from 'drizzle-orm';
import type { Secrets } from '../crypto';
import type { DbOrTx } from '../db/client';
import { deployment } from '../db/schema';

/**
 * Prefixes frameworks bake into a build (into the browser bundle, mostly), so
 * a change to one needs a new build even though it's "only" a variable.
 */
export const BUILD_TIME_PREFIXES = [
	'NEXT_PUBLIC_',
	'VITE_',
	'PUBLIC_',
	'REACT_APP_',
	'NUXT_PUBLIC_',
	'EXPO_PUBLIC_'
] as const;

export const isBuildTimeVariable = (key: string) =>
	BUILD_TIME_PREFIXES.some((prefix) => key.startsWith(prefix));

type Reused = {
	image: string;
	commit: string;
	scan: typeof deployment.$inferSelect.scan;
	from: string;
};

/** What a build depends on: the repository, branch and directory, and the build settings. */
function buildInputs(config: ServiceConfig) {
	if (config.source?.type !== 'repo') return null;
	const source = { ...config.source, autoDeploy: undefined };
	const build = { ...config.build, watchPaths: undefined, rebuildOnVariableChange: undefined };
	return JSON.stringify({ source, build });
}

/**
 * The image a new deployment of a source service can run without building:
 * its current one, when only runtime variables changed. Applying a change used
 * to build again every time, and since variables reach the build as secrets,
 * any change missed the build cache too: minutes for a new `DATABASE_URL`.
 *
 * It builds anyway when the build's inputs changed, when a changed variable is
 * one frameworks bake in (`NEXT_PUBLIC_…`), when the service asks to rebuild on
 * variable changes, or when it doesn't deploy every push (the running image
 * may then be behind its branch, and applying is how it catches up).
 */
export function reusableImage(
	db: DbOrTx,
	secrets: Secrets,
	serviceId: string,
	environmentId: string,
	config: ServiceConfig,
	variables: Record<string, string>
): Reused | null {
	if (config.source?.type !== 'repo' || config.source.autoDeploy === false) return null;
	if (config.build.rebuildOnVariableChange) return null;
	const latest = db
		.select()
		.from(deployment)
		.where(and(eq(deployment.serviceId, serviceId), eq(deployment.environmentId, environmentId)))
		.orderBy(desc(deployment.createdAt), desc(deployment.id))
		.limit(1)
		.get();
	// the newest deployment, built and started; a newer one still building or failed decides nothing
	if (!latest?.image || !latest.commit || !['active', 'crashed'].includes(latest.status))
		return null;
	if (buildInputs(latest.config) !== buildInputs(config)) return null;
	let before: Record<string, string>;
	try {
		before = JSON.parse(secrets.decrypt(latest.variables)) as Record<string, string>;
	} catch {
		return null;
	}
	const keys = new Set([...Object.keys(before), ...Object.keys(variables)]);
	for (const key of keys) {
		if (before[key] !== variables[key] && isBuildTimeVariable(key)) return null;
	}
	return { image: latest.image, commit: latest.commit, scan: latest.scan, from: latest.id };
}
