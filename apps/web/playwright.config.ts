import { defineConfig } from '@playwright/test';

/** Set TRAMLINE_E2E_DOCKER=1 to also run an agent and the tests that deploy real containers. */
const docker = process.env.TRAMLINE_E2E_DOCKER === '1';
export const INGRESS_PORT = 8088;

/** Built from this checkout before the run; mesh containers run it. */
export const E2E_AGENT_IMAGE = 'tramline-agent:e2e';

/** A second node: a Docker-in-Docker daemon, its API and ingress published on loopback only. */
export const E2E_NODE = {
	container: 'tramline-e2e-node2',
	dockerPort: 23750,
	ingressPort: 18088,
	healthPort: 7173
};

/** An S3-compatible bucket for the backup tests (Versity Gateway on a local directory). */
export const E2E_S3 = {
	port: 9900,
	container: 'tramline-e2e-s3',
	image:
		'versity/versitygw:v1.8.0@sha256:30292fc2eeacc67a36993b01f7a7a5e3361a19cced0e80c1d71cfa2a4b0a2499',
	bucket: 'tramline-e2e',
	accessKeyId: 'e2e-access-key',
	secretAccessKey: 'e2e-secret-key-not-for-production'
};

/** Control-plane backups to the test bucket; the scheduler's first pass runs a minute after start. */
export function controlPlaneBackupEnv() {
	return {
		TRAMLINE_BACKUP_S3_ENDPOINT: `http://localhost:${E2E_S3.port}`,
		TRAMLINE_BACKUP_S3_BUCKET: E2E_S3.bucket,
		TRAMLINE_BACKUP_S3_PREFIX: 'install',
		TRAMLINE_BACKUP_S3_ACCESS_KEY_ID: E2E_S3.accessKeyId,
		TRAMLINE_BACKUP_S3_SECRET_ACCESS_KEY: E2E_S3.secretAccessKey
	};
}

export default defineConfig({
	testDir: 'e2e',
	testMatch: '**/*.e2e.{ts,js}',
	globalSetup: './e2e/setup.ts',
	globalTeardown: './e2e/teardown.ts',
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
	// builds and image scans run alongside the UI tests and load the machine, so give those more room
	...(docker ? { timeout: 90_000, expect: { timeout: 15_000 } } : {}),
	use: { baseURL: 'http://localhost:4173', trace: 'retain-on-failure' },
	projects: [
		{ name: 'e2e', testIgnore: '**/nodes.e2e.ts' },
		// The second node is put in service for a while: alongside other tests it would take their
		// deployments, then strand them when it's drained and removed (they sat at Deploying until
		// their test timed out). So it runs last, alone.
		{ name: 'nodes', testMatch: '**/nodes.e2e.ts', dependencies: ['e2e'] }
	],
	webServer: [
		{
			// fresh database and data directory per run so tests never depend on leftover state. It runs
			// the production server, over plain HTTP like a LAN install
			// its output goes to a file CI keeps (with the agent's), to explain a flaky test afterwards
			command:
				'rm -rf data/e2e data/e2e.db* data/e2e-logs && mkdir -p data/e2e-logs && pnpm build && PORT=4173 pnpm start > data/e2e-logs/server.log 2>&1',
			port: 4173,
			reuseExistingServer: false,
			env: {
				TRAMLINE_DATABASE_PATH: 'data/e2e.db',
				TRAMLINE_DATA_DIR: 'data/e2e',
				TRAMLINE_SECRET_KEY: 'e2e-only-secret-key-not-for-production-use',
				TRAMLINE_URL: 'http://localhost:4173',
				TRAMLINE_INGRESS_PORT: String(INGRESS_PORT),
				TRAMLINE_AUTH_RATE_LIMIT: 'false',
				// the nodes test claims the install mid-run; other tests still sign up freely
				TRAMLINE_SIGNUP: 'open',
				// builds into its own output directory, so a running `pnpm dev` is never disturbed
				TRAMLINE_E2E: '1',
				TRAMLINE_FAKE_ADAPTER: '1',
				// no calls to GitHub for releases from the tests
				TRAMLINE_UPDATES: 'off',
				// a few made-up networks for the addresses tests come from, instead of downloading the real table
				TRAMLINE_ASN_DATA_URL: `file://${import.meta.dirname}/e2e/fixtures/ip2asn.tsv`,
				// with Docker, the install's own database is snapshotted to the test bucket
				...(docker ? controlPlaneBackupEnv() : {})
			}
		},
		...(docker
			? [
					{
						command: `mkdir -p ${import.meta.dirname}/data/e2e-logs && pnpm --filter @tramline/agent start > ${import.meta.dirname}/data/e2e-logs/agent.log 2>&1`,
						url: 'http://127.0.0.1:7172',
						reuseExistingServer: false,
						env: {
							TRAMLINE_URL: 'http://localhost:4173',
							TRAMLINE_AGENT_TOKEN_FILE: `${import.meta.dirname}/data/e2e/local-agent.token`,
							// outside data/e2e so the checksum-verified Railpack and Trivy downloads are reused
							TRAMLINE_AGENT_STATE_DIR: `${import.meta.dirname}/data/e2e-agent`,
							TRAMLINE_AGENT_HEALTH_PORT: '7172',
							TRAMLINE_MESH_IMAGE: E2E_AGENT_IMAGE
						}
					},
					{
						// answers 403 to anonymous requests, which Playwright counts as up
						command: [
							'docker run --rm',
							`--name ${E2E_S3.container}`,
							`-p ${E2E_S3.port}:7070`,
							'--entrypoint sh',
							E2E_S3.image,
							`-c 'mkdir -p /tmp/s3/${E2E_S3.bucket} && exec versitygw --access ${E2E_S3.accessKeyId} --secret ${E2E_S3.secretAccessKey} --port :7070 posix /tmp/s3'`
						].join(' '),
						url: `http://127.0.0.1:${E2E_S3.port}/`,
						reuseExistingServer: false
					}
				]
			: [])
	]
});
