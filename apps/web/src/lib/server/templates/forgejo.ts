import type { TemplateInput } from '@tramline/contracts';

/**
 * Before Forgejo serves anything: its tables, the first admin, and the runner.
 * Safe to run at every start. There is never a moment when whoever finds the
 * domain first could make themselves the admin.
 */
export const FORGEJO_START = `#!/bin/sh
set -eu
forgejo() { /usr/local/bin/forgejo -c "$GITEA_APP_INI" "$@"; }

forgejo migrate

# the header line, then one line for each admin
admins=$(forgejo admin user list --admin | grep -cE '^[0-9]+ ' || true)
if [ "$admins" = 0 ]; then
  forgejo admin user create --admin --username "$ADMIN_USERNAME" --email "$ADMIN_EMAIL" \\
    --password "$ADMIN_PASSWORD" --must-change-password=false
fi

printf %s "$RUNNER_SECRET" | forgejo forgejo-cli actions register --secret-stdin --name tramline --keep-labels
echo

unset ADMIN_PASSWORD RUNNER_SECRET
exec /usr/local/bin/forgejo -c "$GITEA_APP_INI" web
`;

export const RUNNER_VERSION = '13.3.0';

/**
 * The runner's own image has no Node, which most actions need, and can't
 * install anything, so its binary runs in an image that has the usual tools.
 * It's kept on the volume, and checked against its pinned checksum every time.
 */
export const RUNNER_START = `#!/bin/sh
set -eu
umask 077
case "$(uname -m)" in
  x86_64) arch=amd64 sum=29c95bf65db9444abdd08851c46c26fd81fc6849033d2b055cadcedb1014c5de ;;
  aarch64) arch=arm64 sum=ab81eb1bf3e473b7c18be44810e1ff4d73467f93d181754dcab20bd495152a6d ;;
  *) echo "The Forgejo runner has no build for $(uname -m)" >&2; exit 1 ;;
esac
name=forgejo-runner-${RUNNER_VERSION}-linux-$arch
bin=$HOME/bin/$name
verify() { echo "$sum  $1" | sha256sum -c --status; }

mkdir -p "$HOME/bin" "$HOME/work"
if [ ! -f "$bin" ] || ! verify "$bin"; then
  curl -fsSL --retry 5 -o "$bin.new" "https://code.forgejo.org/forgejo/runner/releases/download/v${RUNNER_VERSION}/$name"
  verify "$bin.new" || { echo "The runner's download doesn't match its checksum" >&2; exit 1; }
  mv "$bin.new" "$bin"
fi
chmod 700 "$bin"

# Forgejo makes the runner's id from the first 16 characters of the secret
uuid=$(printf %s "$REGISTRATION_SECRET" | cut -c1-16 | tr -d '\\n' | od -An -tx1 | tr -d ' \\n' |
  sed -E 's/^(.{8})(.{4})(.{4})(.{4})(.{12})$/\\1-\\2-\\3-\\4-\\5/')
cat > "$HOME/config.yml" <<CONFIG
runner:
  capacity: 1
  shutdown_timeout: 0s
  labels: ["ubuntu-latest:host", "debian:host", "self-hosted:host"]
host:
  workdir_parent: $HOME/work
server:
  connections:
    forgejo:
      url: $FORGEJO_URL
      uuid: $uuid
      token: $REGISTRATION_SECRET
CONFIG

# jobs are given the runner's whole environment, so the secret can't be in it
unset REGISTRATION_SECRET
umask 022
exec "$bin" daemon --config "$HOME/config.yml"
`;

/** Forgejo with its own Postgres, and a runner for Forgejo Actions that needs no Docker. */
export const forgejo: TemplateInput = {
	id: 'forgejo',
	version: 1,
	name: 'Forgejo',
	tagline: 'Git hosting with pull requests, packages and CI',
	description:
		'Forgejo, a self-hosted Git service, on a public domain with its own Postgres and a runner for Forgejo Actions. Tramline creates the admin account and connects the runner, so there is nothing to set up. Clone and push over HTTPS. Jobs run inside the runner’s container, which has Node, Python and Git, rather than in a container each.',
	icon: 'git-branch',
	tags: ['git', 'ci', 'postgres'],
	docsUrl: 'https://forgejo.org/docs/v15.0/',
	questions: [
		{
			key: 'ADMIN_USERNAME',
			label: 'Admin username',
			description: 'For the first account. Forgejo reserves some names, like “admin”.',
			default: 'forgejo-admin'
		},
		{
			key: 'ADMIN_EMAIL',
			label: 'Admin email',
			placeholder: 'you@example.com',
			required: true
		}
	],
	// its images, unpacked (measured from the registry, compressed, times about three and a half)
	diskGb: 2.5,
	services: [
		{
			key: 'forgejo',
			name: 'forgejo',
			icon: 'git-branch',
			// the long-term support release
			image:
				'data.forgejo.org/forgejo/forgejo:15.0.15-rootless@sha256:976f532ed1953db0464b45f7efacaf5a28da77b57cd2ce56fb5c00a4bc2d8507',
			config: {
				deploy: {
					dependsOn: ['postgres'],
					startCommand: 'exec sh /etc/tramline/forgejo.sh',
					files: [{ path: '/etc/tramline/forgejo.sh', content: FORGEJO_START }],
					healthcheckPath: '/api/healthz',
					restartPolicy: 'always',
					memoryRequestMb: 384,
					cpuRequest: 0.25
				},
				networking: { port: 3000, publicDomain: true },
				volume: { mountPath: '/var/lib/gitea' }
			},
			variables: {
				ADMIN_USERNAME: '${{ answers.ADMIN_USERNAME }}',
				ADMIN_EMAIL: '${{ answers.ADMIN_EMAIL }}',
				ADMIN_PASSWORD: {
					generate: 'secret',
					length: 24,
					revealOnce: true,
					label: 'Forgejo admin password'
				},
				RUNNER_SECRET: { generate: 'secret', length: 40, encoding: 'hex' },
				FORGEJO__security__INSTALL_LOCK: 'true',
				FORGEJO__security__SECRET_KEY: { generate: 'secret', length: 64 },
				FORGEJO__server__DOMAIN: '${{ TRAMLINE_PUBLIC_DOMAIN }}',
				FORGEJO__server__ROOT_URL: 'https://${{ TRAMLINE_PUBLIC_DOMAIN }}/',
				FORGEJO__server__HTTP_PORT: '3000',
				FORGEJO__server__DISABLE_SSH: 'true',
				FORGEJO__server__LFS_START_SERVER: 'true',
				FORGEJO__database__DB_TYPE: 'postgres',
				FORGEJO__database__HOST: '${{ postgres.TRAMLINE_PRIVATE_DOMAIN }}:5432',
				FORGEJO__database__NAME: '${{ postgres.POSTGRES_DB }}',
				FORGEJO__database__USER: '${{ postgres.POSTGRES_USER }}',
				FORGEJO__database__PASSWD: '${{ postgres.POSTGRES_PASSWORD }}',
				FORGEJO__database__SSL_MODE: 'disable',
				// jobs run with the runner's own access, so accounts are for people an admin adds
				FORGEJO__service__DISABLE_REGISTRATION: 'true',
				FORGEJO__actions__ENABLED: 'true'
			},
			position: { x: 0, y: 0 }
		},
		{
			key: 'runner',
			name: 'runner',
			icon: 'play',
			image:
				'node:24.24.0-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f',
			config: {
				deploy: {
					dependsOn: ['forgejo'],
					startCommand: 'exec sh /etc/tramline/runner.sh',
					files: [{ path: '/etc/tramline/runner.sh', content: RUNNER_START }],
					restartPolicy: 'always',
					memoryMb: 2048,
					memoryRequestMb: 512,
					cpuRequest: 0.25
				},
				volume: { mountPath: '/data' }
			},
			variables: {
				HOME: '/data',
				FORGEJO_URL: 'http://${{ forgejo.TRAMLINE_PRIVATE_DOMAIN }}:3000/',
				REGISTRATION_SECRET: '${{ forgejo.RUNNER_SECRET }}'
			},
			position: { x: 0, y: 180 }
		},
		{
			key: 'postgres',
			name: 'postgres',
			database: 'postgres',
			image:
				'postgres:17.12@sha256:0d938e975177bef9f1f61f3f9dbcf2e0aa0a139568f66d3415ed8892eb97f6ac',
			config: {
				deploy: { restartPolicy: 'always', memoryRequestMb: 256, cpuRequest: 0.25 },
				networking: { port: 5432 },
				volume: { mountPath: '/var/lib/postgresql/data' }
			},
			variables: {
				POSTGRES_USER: 'forgejo',
				POSTGRES_PASSWORD: { generate: 'secret', length: 32 },
				POSTGRES_DB: 'forgejo',
				PGUSER: '${{ POSTGRES_USER }}',
				PGPASSWORD: '${{ POSTGRES_PASSWORD }}',
				PGDATABASE: '${{ POSTGRES_DB }}'
			},
			position: { x: 320, y: 0 }
		}
	],
	notes: [
		'Sign in on Forgejo’s public domain with the admin username you chose and the password shown above. Registration is closed: add people under Site administration → User accounts.',
		'Clone and push over HTTPS, with an access token as the password (Settings → Applications). SSH is off.',
		'Workflows go in .forgejo/workflows with “runs-on: ubuntu-latest”. Jobs run straight in the runner’s container: “container:”, “services:” and Docker builds don’t work.',
		'Jobs share the runner’s container and its connection to Forgejo, so only give people you trust write access to a repository. To do without CI, delete the runner service.',
		'Back up both volumes: repositories are on forgejo’s, and issues, pull requests and accounts are in postgres.'
	]
};
