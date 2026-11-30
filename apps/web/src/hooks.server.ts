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
import { ensureLocalNode } from '#lib/server/nodes/registry.js';
import { ensureSetupToken } from '#lib/server/domain/admins.js';
import { securityHeaders } from '#lib/server/security.js';
import { settings } from '#lib/server/settings.server.js';
import { reachableFromInternet } from '#lib/server/settings.js';
import { secrets } from '#lib/server/api/handler.js';
import { pollRepositories } from '#lib/server/github/poll.js';
import { runBackupSchedules } from '#lib/server/domain/backups.js';
import { isLocal, recheckDomains } from '#lib/server/domain/domains.js';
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
import { createInitialModeExpression } from 'mode-watcher';

const RECONCILE_INTERVAL_MS = 2_000;
const BACKUP_SCHEDULE_INTERVAL_MS = 60_000;
const METRICS_INTERVAL_MS = 60_000;
const AUTOSCALE_INTERVAL_MS = 30_000;
const PRICE_SYNC_INTERVAL_MS = 10 * 60_000;
const THEME_SCRIPT = createInitialModeExpression({ defaultMode: 'dark' });

export const init: ServerInit = () => {
	if (building) return;
	if (TRAMLINE_FAKE_ADAPTER) registerFakeAdapter();
	ensureLocalNode(db, settings.dataDir);
	const setup = ensureSetupToken(db, settings.dataDir);
	if (setup) {
		console.log(
			`[tramline] no install admin yet: sign in, open Nodes, and claim the install with the token in ${setup}`
		);
	}

	// survive dev-server HMR re-running this hook
	const g = globalThis as { __tramlineReconciler?: () => void };
	g.__tramlineReconciler?.();
	const run = () => {
		try {
			reconcile(db, settings);
		} catch (error) {
			console.error('[reconciler]', error);
		}
	};
	const timer = setInterval(run, RECONCILE_INTERVAL_MS);
	const unsubscribe = onChange(() => queueMicrotask(run));

	// with webhooks, polling is only a safety net for missed deliveries
	const pollEvery = (reachableFromInternet(settings) ? 5 : 1) * TRAMLINE_GIT_POLL_SECONDS * 1000;
	let polling = false;
	const poll = setInterval(
		async () => {
			if (polling) return;
			polling = true;
			await pollRepositories(db, secrets, settings).finally(() => (polling = false));
		},
		pollEvery || 2 ** 31 - 1
	);

	// scheduled backups, retention and timed-out jobs; snapshots of this database and drills
	let scheduling = false;
	const schedules = setInterval(async () => {
		if (scheduling) return;
		scheduling = true;
		await runBackupSchedules(db, secrets)
			.then(() => runControlPlaneBackups(db, controlPlaneBackups))
			.then(() => recheckDomains(db, { localInstall: isLocal(settings.baseDomain) }))
			.then(() => reconcileTunnel(db, secrets))
			.then(() => pruneAuditLog(db))
			.then(() => pruneExpiredTokens(db))
			.then(() => pruneLogs(settings.dataDir))
			.catch((error) => console.error('[backups]', error))
			.finally(() => (scheduling = false));
	}, BACKUP_SCHEDULE_INTERVAL_MS);

	// the IP-to-network table for access logs: loaded now, downloaded again once a week
	void asnData.refresh();
	const asnRefresh = setInterval(() => void asnData.refresh(), METRICS_INTERVAL_MS);

	// metric rollups and retention, then alerts
	let measuring = false;
	const metricJobs = setInterval(async () => {
		if (measuring) return;
		measuring = true;
		await runMetricsJobs(db, TRAMLINE_ALERT_WEBHOOK_URL)
			.then(() => pruneAccessLogs(db, settings.traffic ?? DEFAULT_TRAFFIC))
			.catch((error) => console.error('[metrics]', error))
			.finally(() => (measuring = false));
	}, METRICS_INTERVAL_MS);

	// machine prices for comparisons, a few regions at a time
	let pricing = false;
	const prices = setInterval(async () => {
		if (pricing) return;
		pricing = true;
		await syncPrices(db, secrets)
			.catch((error) => console.error('[prices]', error))
			.finally(() => (pricing = false));
	}, PRICE_SYNC_INTERVAL_MS);

	// what nodes and services have cost, added up as time passes
	let spendFrom = new Date();
	const spend = setInterval(() => {
		const now = new Date();
		try {
			accrueSpend(db, spendFrom, now);
		} catch (error) {
			console.error('[spend]', error);
		}
		spendFrom = now;
	}, SPEND_INTERVAL_MS);

	// agents on the latest image, one node at a time
	const agentUpdates = setInterval(() => {
		try {
			autoUpdateAgents(db, secrets, settings);
		} catch (error) {
			console.error('[agent updates]', error);
		}
	}, METRICS_INTERVAL_MS);

	// node pools: add machines for waiting work, remove idle ones
	let scaling = false;
	const scaler = setInterval(async () => {
		if (scaling) return;
		scaling = true;
		await autoscale(db, secrets, settings)
			.catch((error) => console.error('[pools]', error))
			.finally(() => (scaling = false));
	}, AUTOSCALE_INTERVAL_MS);

	g.__tramlineReconciler = () => {
		clearInterval(scaler);
		clearInterval(timer);
		clearInterval(poll);
		clearInterval(schedules);
		clearInterval(metricJobs);
		clearInterval(asnRefresh);
		clearInterval(agentUpdates);
		clearInterval(prices);
		clearInterval(spend);
		unsubscribe();
	};
};

export const handle: Handle = async ({ event, resolve }) => {
	const session = await auth.api.getSession({ headers: event.request.headers });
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
