import type { TemplateInput } from '@tramline/contracts';

/**
 * Exposes Convex's HTTP action routes (`CONVEX_SITE_ORIGIN`) on a standard HTTPS
 * public domain without relying on a second port: Convex's port 3211 proxy simply
 * prepends `/http` and forwards to port 3210, so Caddy mirrors that over Tramline's
 * private network (working identically on single-node and multi-node mesh clusters).
 */
const SITE_CADDYFILE = `{
	auto_https off
}

:8080 {
	rewrite * /http{uri}
	reverse_proxy http://\${{ CONVEX_HOST }}:3210
}
`;

/** Self-hosted Convex: backend (SQLite + local storage), HTTP actions proxy and private dashboard. */
export const convex: TemplateInput = {
	id: 'convex',
	version: 1,
	name: 'Convex',
	tagline: 'Self-hosted reactive backend, HTTP actions and dashboard',
	description:
		'Convex self-hosted backend (SQLite + file storage on a volume), an HTTP actions site proxy for auth and webhooks, and the Convex dashboard (private by default). Tramline generates the instance secret and admin key at install so desktop apps like yoji or the Convex CLI can connect without SSH.',
	icon: 'convex',
	tags: ['backend', 'realtime', 'database', 'yoji'],
	docsUrl: 'https://github.com/get-convex/convex-backend/tree/main/self-hosted',
	questions: [
		{
			key: 'INSTANCE_NAME',
			label: 'Instance name',
			description:
				'Identifies this deployment in admin keys and the dashboard (letters, digits, dashes).',
			placeholder: 'convex-self-hosted',
			default: 'convex-self-hosted'
		}
	],
	// its images, unpacked (measured from the registry, compressed, times about three and a half)
	diskGb: 2,
	services: [
		{
			key: 'convex',
			name: 'convex',
			icon: 'convex',
			image:
				'ghcr.io/convex/convex-backend:336dbce5987573a127e70762fc1e28960fd02a2c@sha256:05908e9126e6c3fdbf0eb48e008f5c7687e80e260e7abefb0b648fdd263af747',
			config: {
				deploy: {
					restartPolicy: 'always',
					memoryRequestMb: 512,
					cpuRequest: 0.25,
					healthcheckPath: '/version'
				},
				networking: { port: 3210, publicDomain: true },
				volume: { mountPath: '/convex/data' }
			},
			variables: {
				INSTANCE_NAME: '${{ answers.INSTANCE_NAME }}',
				INSTANCE_SECRET: { generate: 'secret', length: 64, encoding: 'hex' },
				CONVEX_ADMIN_KEY: {
					generate: 'convex-admin-key',
					secret: 'INSTANCE_SECRET',
					instanceName: 'INSTANCE_NAME',
					label: 'Convex admin key'
				},
				CONVEX_CLOUD_ORIGIN: 'https://${{ TRAMLINE_PUBLIC_DOMAIN }}',
				CONVEX_SITE_ORIGIN: 'https://${{ site.TRAMLINE_PUBLIC_DOMAIN }}',
				DISABLE_BEACON: 'true',
				DOCUMENT_RETENTION_DELAY: '172800'
			},
			position: { x: 0, y: 0 }
		},
		{
			key: 'site',
			name: 'site',
			icon: 'globe',
			image:
				'caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d',
			config: {
				deploy: {
					dependsOn: ['convex'],
					restartPolicy: 'always',
					memoryRequestMb: 32,
					cpuRequest: 0.05,
					files: [{ path: '/etc/caddy/Caddyfile', content: SITE_CADDYFILE }]
				},
				networking: { port: 8080, publicDomain: true }
			},
			variables: {
				CONVEX_HOST: '${{ convex.TRAMLINE_PRIVATE_DOMAIN }}'
			},
			position: { x: 320, y: 0 }
		},
		{
			key: 'dashboard',
			name: 'dashboard',
			icon: 'layout-dashboard',
			image:
				'ghcr.io/convex/convex-dashboard:336dbce5987573a127e70762fc1e28960fd02a2c@sha256:f746883755f24c06091784e0b1b5524cb3cb3f39bed3baa15d362ff2e3e60607',
			config: {
				deploy: {
					dependsOn: ['convex'],
					restartPolicy: 'always',
					memoryRequestMb: 128,
					cpuRequest: 0.05
				},
				// private by default; enable a public domain in Settings → Networking when needed
				networking: { port: 6791, publicDomain: false }
			},
			variables: {
				NEXT_PUBLIC_DEPLOYMENT_URL: 'https://${{ convex.TRAMLINE_PUBLIC_DOMAIN }}'
			},
			position: { x: 320, y: 180 }
		}
	],
	notes: [
		'Connect yoji or the Convex CLI using https://<convex public domain> (CONVEX_SELF_HOSTED_URL) and the Convex admin key shown above (CONVEX_SELF_HOSTED_ADMIN_KEY). In yoji, paste both during first-run setup: yoji pushes its own functions and signs you in as owner.',
		'Remote clients (including yoji and OAuth callbacks for Google, Slack or Asana) require HTTPS: attach a real domain with TLS or a Cloudflare Tunnel before connecting.',
		'The Convex dashboard starts private. When you want to inspect tables, logs or environment variables, turn on a public domain in dashboard → Settings → Networking (signing in still requires the admin key).',
		'Database state and uploaded files live on the convex service’s /convex/data volume. Enable volume backups for convex in Tramline, and keep your admin key safe.'
	]
};
