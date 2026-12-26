import { building } from '$app/env';
import type { Handle, ServerInit } from '@sveltejs/kit/hooks';
import { svelteKitHandler } from 'better-auth/svelte-kit';
import { auth } from '#lib/server/auth.js';
import { db } from '#lib/server/db/index.js';
import { onChange } from '#lib/server/nodes/bus.js';
import { reconcile } from '#lib/server/nodes/reconciler.js';
import { autoUpdateAgents } from '#lib/server/nodes/auto-update.js';
import { syncPrices } from '#lib/server/prices/catalog.js';
import { accrueSpend, SPEND_INTERVAL_MS } from '#lib/server/prices/costs.js';
import { publicPlainHttp } from '#lib/server/plain-http.js';
import { ensureLocalNode, join } from '#lib/server/nodes/registry.js';
import type { NodeSpec } from '@tramline/adapter-sdk';
import { ensureSetupToken } from '#lib/server/domain/admins.js';
import { securityHeaders } from '#lib/server/security.js';
import { settings } from '#lib/server/settings.server.js';
import { reachableFromInternet } from '#lib/server/settings.js';
import { secrets } from '#lib/server/api/handler.js';
import { pollRepositories } from '#lib/server/github/poll.js';
import { runBackupSchedules } from '#lib/server/domain/backups.js';
import { isLocal, recheckDomains } from '#lib/server/domain/domains.js';
import { pruneHistory } from '#lib/server/domain/history.js';
import { reconcileTunnel } from '#lib/server/domain/public-access.js';
import { autoscale } from '#lib/server/domain/pools.js';
import { pruneAuditLog } from '#lib/server/domain/tokens.js';
import { pruneExpiredTokens } from '#lib/server/domain/oidc.js';
import { pruneLogs } from '#lib/server/nodes/logs.js';
import { controlPlaneBackups } from '#lib/server/backups/config.server.js';
import { runControlPlaneBackups } from '#lib/server/backups/control-plane-jobs.js';
import { runMetricsJobs } from '#lib/server/metrics/alerts.js';
import { DEFAULT_TRAFFIC } from '#lib/server/settings.js';
import { asnData } from '#lib/server/traffic/asn.server.js';
import { pruneAccessLogs } from '#lib/server/traffic/store.js';
import {
	TRAMLINE_ALERT_WEBHOOK_URL,
	TRAMLINE_FAKE_ADAPTER,
	TRAMLINE_GIT_POLL_SECONDS
} from '$app/env/private';
import { registerFakeAdapter } from '#lib/server/adapters/registry.js';
import { checkForUpdates, RELEASE_CHECK_INTERVAL_MS } from '#lib/server/updates/index.js';
import { runBucketJobs, runBucketUpkeep } from '#lib/server/domain/buckets/jobs.js';
import { syncMachinePorts } from '#lib/server/domain/machine-ports.js';
import { createInitialModeExpression } from 'mode-watcher';

const RECONCILE_INTERVAL_MS = 2_000;
const BACKUP_SCHEDULE_INTERVAL_MS = 60_000;
const METRICS_INTERVAL_MS = 60_000;
const AUTOSCALE_INTERVAL_MS = 30_000;
/** Bucket keys a deploy waits for are made by this job. */
const BUCKETS_INTERVAL_MS = 5_000;
const MACHINE_PORTS_INTERVAL_MS = 5_000;
const PRICE_SYNC_INTERVAL_MS = 10 * 60_000;
const THEME_SCRIPT = createInitialModeExpression({ defaultMode: 'dark' });

/** Runs `fn` once, `delayMs` after starting; `delayMs <= 0` never. Failures are the job's to report. */
function onceAfter(delayMs: number, fn: () => unknown | Promise<unknown>) {
	if (delayMs <= 0) return () => {};
	const timer = setTimeout(
		() =>
			void Promise.resolve()
				.then(fn)
				.catch(() => {}),
		delayMs
	);
	timer.unref?.();
	return () => clearTimeout(timer);
}

/**
 * Schedules a non-overlapping periodic job. Both synchronous throws and rejected
 * promises are caught and logged under `[name]`, and `intervalMs <= 0` disables the job.
 */
function scheduleJob(name: string, intervalMs: number, fn: () => unknown | Promise<unknown>) {
	if (intervalMs <= 0) return () => {};
	let running = false;
	const timer = setInterval(() => {
		if (running) return;
		running = true;
		Promise.resolve()
			.then(fn)
			.catch((error) => console.error(`[${name}]`, error))
			.finally(() => {
				running = false;
			});
	}, intervalMs);
	return () => clearInterval(timer);
}

/** Runs independent maintenance tasks in order so one failure never skips the rest. */
async function runAll(tasks: [string, () => unknown | Promise<unknown>][]) {
	for (const [name, fn] of tasks) {
		try {
			await fn();
		} catch (error) {
			console.error(`[${name}]`, error);
		}
	}
}

/**
 * End-to-end tests: a fake machine named `boots-…` enrolls itself a moment
 * after it's created, as a real one would once it has booted. Others wait to
 * enroll forever, as tests of provisioning expect.
 */
function enrollFakeMachine(spec: NodeSpec) {
	if (!spec.name.startsWith('boots-')) return;
	setTimeout(() => {
		try {
			join(db, spec.install.token, {
				protocol: 1,
				agentVersion: 'e2e',
				hostname: spec.name,
				os: 'linux',
				arch: 'x64',
				cpus: 2,
				memoryMb: 4096,
				docker: { version: '27.0.0' }
			});
		} catch (error) {
			console.error(`[fake] ${spec.name} couldn't enroll:`, error);
		}
	}, 500);
}

export const init: ServerInit = () => {
	if (building) return;
	if (TRAMLINE_FAKE_ADAPTER) {
		registerFakeAdapter({
			onCreate: enrollFakeMachine,
			// a bigger size than Small, for changing a machine's size to
			extraOffers: [
				{
					id: 'medium',
					name: 'Medium',
					vcpus: 4,
					memoryMb: 8192,
					diskGb: 80,
					arch: 'amd64',
					gpu: null,
					hourly: 0.02,
					spotHourly: null,
					egressPerGb: 0.01
				}
			]
		});
	}
	ensureLocalNode(db, settings.dataDir);
	const exposed = publicPlainHttp(settings.publicUrl);
	if (exposed) {
		console.warn(
			`[tramline] TRAMLINE_URL is plain HTTP to a public address (${exposed}): passwords and sessions cross the network unencrypted. Put HTTPS in front of Tramline, or keep it off the internet and reach it over SSH or a VPN.`
		);
	}
	const setup = ensureSetupToken(db, settings.dataDir);
	if (setup) {
		console.log(
			`[tramline] no install admin yet: sign in, open Nodes, and claim the install with the token in ${setup}`
		);
	}

	// survive dev-server HMR re-running this hook
	const g = globalThis as { __tramlineReconciler?: () => void };
	g.__tramlineReconciler?.();

	let queued = false;
	const runReconcile = () => {
		queued = false;
		try {
			reconcile(db, settings);
		} catch (error) {
			console.error('[reconciler]', error);
		}
	};
	const unsubscribe = onChange(() => {
		if (queued) return;
		queued = true;
		queueMicrotask(runReconcile);
	});

	// with webhooks, polling is only a safety net for missed deliveries
	const pollEvery = (reachableFromInternet(settings) ? 5 : 1) * TRAMLINE_GIT_POLL_SECONDS * 1000;

	// the IP-to-network table for access logs: loaded now, downloaded again once a week
	void asnData.refresh().catch((error) => console.error('[asn]', error));

	// what nodes and services have cost, added up as time passes
	let spendFrom = new Date();

	const cleanups = [
		unsubscribe,
		scheduleJob('reconciler', RECONCILE_INTERVAL_MS, runReconcile),
		scheduleJob('git-poll', pollEvery, () => pollRepositories(db, secrets, settings)),
		scheduleJob('maintenance', BACKUP_SCHEDULE_INTERVAL_MS, () =>
			runAll([
				[
					'backups',
					() => runBackupSchedules(db, secrets, { allowLoopback: isLocal(settings.baseDomain) })
				],
				['control-plane-backups', () => runControlPlaneBackups(db, controlPlaneBackups)],
				['domains', () => recheckDomains(db, { localInstall: isLocal(settings.baseDomain) })],
				['tunnel', () => reconcileTunnel(db, secrets)],
				['audit-prune', () => pruneAuditLog(db)],
				['oidc-prune', () => pruneExpiredTokens(db)],
				['log-prune', () => pruneLogs(settings.dataDir)],
				['history-prune', () => pruneHistory(db)]
			])
		),
		scheduleJob('asn', METRICS_INTERVAL_MS, () => asnData.refresh()),
		scheduleJob('metrics', METRICS_INTERVAL_MS, () =>
			runAll([
				['metrics', () => runMetricsJobs(db, TRAMLINE_ALERT_WEBHOOK_URL)],
				['access-log-prune', () => pruneAccessLogs(db, settings.traffic ?? DEFAULT_TRAFFIC)]
			])
		),
		scheduleJob('prices', PRICE_SYNC_INTERVAL_MS, () => syncPrices(db, secrets)),
		scheduleJob('spend', SPEND_INTERVAL_MS, () => {
			const now = new Date();
			try {
				accrueSpend(db, spendFrom, now);
			} finally {
				spendFrom = now;
			}
		}),
		scheduleJob('agent-updates', METRICS_INTERVAL_MS, () =>
			autoUpdateAgents(db, secrets, settings)
		),
		scheduleJob('pools', AUTOSCALE_INTERVAL_MS, () => autoscale(db, secrets, settings)),
		scheduleJob('machine-ports', MACHINE_PORTS_INTERVAL_MS, () => syncMachinePorts(db, secrets)),
		scheduleJob('buckets', BUCKETS_INTERVAL_MS, () => runBucketJobs(db, secrets)),
		// emptying a big bucket takes a while, and deploys wait on the job above
		scheduleJob('bucket-upkeep', BUCKETS_INTERVAL_MS, () => runBucketUpkeep(db, secrets)),
		scheduleJob('releases', settings.releases ? RELEASE_CHECK_INTERVAL_MS : 0, () =>
			checkForUpdates(settings)
		),
		// and once soon after starting, so a fresh start knows the latest release
		onceAfter(settings.releases ? 30_000 : 0, () => checkForUpdates(settings))
	];

	const stopAll = () => {
		for (const stop of cleanups) stop();
	};
	const onShutdown = () => {
		stopAll();
		try {
			db.$client.close();
		} catch (error) {
			console.error('[shutdown]', error);
		}
	};
	process.once('sveltekit:shutdown', onShutdown);

	g.__tramlineReconciler = () => {
		process.off('sveltekit:shutdown', onShutdown);
		stopAll();
	};
};

function needsSession(event: Parameters<Handle>[0]['event']) {
	const { pathname } = event.url;
	if (
		pathname === '/api/health' ||
		pathname.startsWith('/api/agent/v1/') ||
		pathname === '/api/github/webhook'
	) {
		return false;
	}
	const authHeader = event.request.headers.get('authorization');
	if (authHeader && /^Bearer\s+/i.test(authHeader)) return false;
	return Boolean(event.request.headers.get('cookie'));
}

export const handle: Handle = async ({ event, resolve }) => {
	const session = needsSession(event)
		? await auth.api.getSession({ headers: event.request.headers })
		: null;
	event.locals.user = session?.user ?? null;
	event.locals.session = session?.session ?? null;

	const response = await svelteKitHandler({
		event,
		resolve: (e) =>
			resolve(e, {
				transformPageChunk: ({ html }) => html.replace('%tramline.theme%', THEME_SCRIPT)
			}),
		auth,
		building
	});
	const headersToSet = Object.entries(securityHeaders(event.url));
	for (const [name, value] of headersToSet) {
		// streamed and immutable responses (e.g. from better-auth) may have locked headers;
		// clone them rather than dropping security headers
		try {
			response.headers.set(name, value);
		} catch {
			const headers = new Headers(response.headers);
			for (const [k, v] of headersToSet) headers.set(k, v);
			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers
			});
		}
	}
	return response;
};
