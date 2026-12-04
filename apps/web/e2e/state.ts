import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** The control plane's database, read as it is now, plus unfinished deployments' log tails. */
export function controlPlaneState(dbPath: string, dataDir: string) {
	const db = new Database(dbPath, {
		readonly: true,
		fileMustExist: true
	});
	try {
		const at = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
		const deployments = db
			.prepare(
				`select d.id, s.name as service, d.status, d.message, d.node_id as nodeId,
					d.created_at as createdAt, d.started_at as startedAt, d.image,
					json_extract(d.config, '$.deploy.replicas') as replicas,
					json_extract(d.config, '$.deploy.healthcheckPath') as healthcheck
				from deployment d join service s on s.id = d.service_id
				where d.status not in ('removed') order by d.created_at`
			)
			.all() as Record<string, unknown>[];
		const unfinished = deployments.filter((d) =>
			['queued', 'building', 'deploying'].includes(String(d.status))
		);
		return {
			at: new Date().toISOString(),
			nodes: (
				db
					.prepare(
						'select id, name, revision, last_seen_at as lastSeenAt, cordoned, edge, info from node'
					)
					.all() as Record<string, unknown>[]
			).map((n) => ({
				...n,
				lastSeenAt: at(n.lastSeenAt as number | null),
				features: JSON.parse(String(n.info ?? '{}')).features,
				info: undefined
			})),
			deployments: deployments.map((d) => ({
				...d,
				createdAt: at(d.createdAt as number),
				startedAt: at(d.startedAt as number | null)
			})),
			containers: (
				db.prepare('select * from container order by deployment_id, replica').all() as Record<
					string,
					unknown
				>[]
			).map((c) => ({ ...c, started_at: at(c.started_at as number | null) })),
			builds: db.prepare('select deployment_id, node_id, state, error, image from build').all(),
			runs: db.prepare("select * from cron_run where status = 'running'").all(),
			logs: Object.fromEntries(
				unfinished.map((d) => {
					const file = path.join(dataDir, 'logs', `${d.id}.log`);
					const lines = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
					return [d.id, lines.slice(-60)];
				})
			)
		};
	} finally {
		db.close();
	}
}
