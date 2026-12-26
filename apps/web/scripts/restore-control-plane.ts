/**
 * Restores Tramline's own database from an encrypted snapshot.
 *
 *   docker compose run --rm web restore --list
 *   docker compose run --rm web restore --check [--snapshot <key>]
 *   docker compose run --rm web restore --yes [--snapshot <key>]
 *
 * From a checkout, it's `pnpm --filter @tramline/web restore-control-plane`
 * instead, which also reads apps/web/.env. It needs TRAMLINE_SECRET_KEY,
 * TRAMLINE_DATABASE_PATH and TRAMLINE_BACKUP_S3_*. It refuses to restore while
 * Tramline is running, and keeps the current database next to the restored one.
 */
import { parseArgs } from 'node:util';
import {
	controlPlaneBucket,
	drillControlPlane,
	listSnapshots,
	restoreControlPlane,
	snapshotKey
} from '../src/lib/server/backups/control-plane';

const { values } = parseArgs({
	args: process.argv.slice(2).filter((arg, i) => i > 0 || arg !== 'restore'),
	options: {
		list: { type: 'boolean' },
		check: { type: 'boolean' },
		yes: { type: 'boolean' },
		snapshot: { type: 'string' }
	}
});

const bucket = controlPlaneBucket(process.env);
const secret = process.env.TRAMLINE_SECRET_KEY;
if (!bucket || !secret) {
	console.error('Set TRAMLINE_SECRET_KEY and TRAMLINE_BACKUP_S3_* (endpoint, bucket and keys).');
	process.exit(1);
}
const key = snapshotKey(secret);

try {
	if (values.list) {
		const snapshots = await listSnapshots(bucket);
		console.log(snapshots.length ? snapshots.join('\n') : 'No snapshots yet.');
	} else if (values.check) {
		const result = await drillControlPlane(bucket, key, { name: values.snapshot });
		console.log(`${result.snapshot} decrypts and passes SQLite's integrity check:`);
		console.log(
			`  ${result.organizations} organizations, ${result.projects} projects, ${result.deployments} deployments`
		);
	} else if (values.yes) {
		const database = process.env.TRAMLINE_DATABASE_PATH || 'data/tramline.db';
		const { snapshot, kept } = await restoreControlPlane(bucket, key, database, {
			name: values.snapshot
		});
		console.log(`Restored ${database} from ${snapshot}.`);
		if (kept) console.log(`The previous database is at ${kept}.`);
		console.log('Start Tramline again.');
	} else {
		console.error('Stop Tramline first, then run with --yes to restore (or --list, --check).');
		process.exit(1);
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
