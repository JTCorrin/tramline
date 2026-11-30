import { DEFAULT_SERVICE_CONFIG, mergeConfig, type ServiceConfig } from '@tramline/contracts';
import type { DbOrTx } from '../db/client';
import type { Secrets } from '../crypto';
import { asc, eq } from 'drizzle-orm';
import {
	environment,
	service,
	serviceInstance,
	stagedChange,
	variable,
	type StagedPayload
} from '../db/schema';
import { effectiveConfig, scopeOf } from './staging';

export interface ServiceState {
	service: typeof service.$inferSelect;
	applied: ServiceConfig | null;
	staged: StagedPayload;
	effective: ServiceConfig;
	appliedVariables: Record<string, string>;
	effectiveVariables: Record<string, string>;
	/** Generated public hostname, once one exists. */
	domain: string | null;
	/** Edge port of its TCP proxy, once assigned. */
	tcpPort: number | null;
}

export interface EnvironmentState {
	environment: typeof environment.$inferSelect;
	shared: {
		staged: StagedPayload;
		applied: Record<string, string>;
		effective: Record<string, string>;
	};
	services: ServiceState[];
}

function deriveEffective(
	applied: Record<string, string>,
	staged: StagedPayload,
	secrets: Secrets
): Record<string, string> {
	const result = { ...applied };
	const edits = staged.variables;
	if (!edits) return result;
	for (const key of edits.unset) delete result[key];
	for (const [key, value] of Object.entries(edits.set)) result[key] = secrets.decrypt(value);
	return result;
}

/** Applied and staged state of every service in one environment, bulk-loaded in 4 queries. */
export function loadEnvironmentState(
	db: DbOrTx,
	secrets: Secrets,
	env: typeof environment.$inferSelect
): EnvironmentState {
	const services = db
		.select()
		.from(service)
		.where(eq(service.projectId, env.projectId))
		.orderBy(asc(service.createdAt), asc(service.id))
		.all();

	const instancesByService = new Map(
		db
			.select()
			.from(serviceInstance)
			.where(eq(serviceInstance.environmentId, env.id))
			.all()
			.map((row) => [row.serviceId, row])
	);

	const stagedByScope = new Map(
		db
			.select({ scope: stagedChange.scope, payload: stagedChange.payload })
			.from(stagedChange)
			.where(eq(stagedChange.environmentId, env.id))
			.all()
			.map((row) => [row.scope, row.payload])
	);

	const appliedByScope = new Map<string, Record<string, string>>();
	for (const row of db
		.select({ scope: variable.scope, key: variable.key, value: variable.value })
		.from(variable)
		.where(eq(variable.environmentId, env.id))
		.all()) {
		let bucket = appliedByScope.get(row.scope);
		if (!bucket) {
			bucket = {};
			appliedByScope.set(row.scope, bucket);
		}
		bucket[row.key] = secrets.decrypt(row.value);
	}

	const sharedScope = scopeOf(null);
	const sharedStaged = stagedByScope.get(sharedScope) ?? {};
	const sharedApplied = appliedByScope.get(sharedScope) ?? {};

	return {
		environment: env,
		shared: {
			staged: sharedStaged,
			applied: sharedApplied,
			effective: deriveEffective(sharedApplied, sharedStaged, secrets)
		},
		services: services.map((svc) => {
			const instance = instancesByService.get(svc.id);
			const applied = instance?.config
				? mergeConfig(DEFAULT_SERVICE_CONFIG, instance.config)
				: null;
			const scope = scopeOf(svc.id);
			const staged = stagedByScope.get(scope) ?? {};
			const appliedVars = appliedByScope.get(scope) ?? {};
			return {
				service: svc,
				applied,
				staged,
				effective: effectiveConfig(applied, staged),
				appliedVariables: appliedVars,
				effectiveVariables: deriveEffective(appliedVars, staged, secrets),
				domain: instance?.domain ?? null,
				tcpPort: instance?.tcpPort ?? null
			};
		})
	};
}

export const hasStaged = (payload: StagedPayload) =>
	Boolean(
		payload.create ||
		(payload.config && Object.keys(payload.config).length) ||
		(payload.variables &&
			(Object.keys(payload.variables.set).length || payload.variables.unset.length))
	);
