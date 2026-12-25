import type { GuideAction, GuideSummary } from '@tramline/contracts';
import type { DocsSlug } from '../../docs/nav';
import type { ServiceState } from '../domain/state';
import type { Facts } from './facts';

export interface StepDefinition {
	id: string;
	title: string;
	/** Plain text, with `**bold**` and `` `code` ``. */
	body: string | ((facts: Facts) => string);
	/** Whether it's done. Without one, people tick it themselves. */
	done?: (facts: Facts) => boolean;
	/** It can be skipped. */
	optional?: boolean;
	action?: GuideAction;
}

export interface GuideDefinition extends Pick<
	GuideSummary,
	'title' | 'summary' | 'topic' | 'keywords'
> {
	id: string;
	docs: DocsSlug;
	/** The services it can be about; left out for a guide about none. */
	about?: (svc: ServiceState) => boolean;
	/** Whether to offer it for what's on the canvas, before anyone searches. */
	suggest: (facts: Facts) => boolean;
	steps: StepDefinition[];
	finish: string | ((facts: Facts) => string);
}

const isApp = (svc: ServiceState) => ['repo', 'image', 'empty'].includes(svc.service.kind);

/** The variable each kind of database offers its address in. */
const ADDRESS: Record<string, string> = {
	postgres: 'DATABASE_URL',
	mysql: 'MYSQL_URL',
	redis: 'REDIS_URL',
	mongo: 'MONGO_URL'
};

/**
 * The guides, in the order they're offered. Write a step as one thing to do.
 * Give it a `done` whenever Tramline can tell: a step that ticks itself is
 * proof that it worked.
 */
export const GUIDES: GuideDefinition[] = [
	{
		id: 'deploy-github',
		title: 'Deploy an app from GitHub',
		summary: 'Build your repository, and deploy again on every push.',
		topic: 'Deploy',
		keywords: ['repo', 'repository', 'git', 'code', 'build', 'push', 'website', 'node', 'python'],
		docs: 'deploys',
		about: (svc) => svc.service.kind === 'repo',
		suggest: ({ state }) => !state.services.some((svc) => svc.service.kind === 'repo'),
		steps: [
			{
				id: 'connect',
				title: 'Connect GitHub',
				body: 'Lets Tramline read your private repositories. An install admin does this once, under **Settings → GitHub**. Skip it if your repository is public.',
				done: (facts) => facts.githubConnected,
				optional: true,
				action: { type: 'page', label: 'Open settings', page: 'settings' }
			},
			{
				id: 'add',
				title: 'Add your repository',
				body: 'Pick one of yours, or paste the address of a public one.',
				done: (facts) => facts.target !== null,
				action: { type: 'add', label: 'Add a repository', kind: 'repo' }
			},
			{
				id: 'address',
				title: 'Give it an address',
				body: 'Set **Port** to the port your app listens on, and turn on **Public domain**. Skip this if nobody visits it, like a worker or a bot.',
				done: ({ target }) =>
					!!target &&
					target.effective.networking.port !== null &&
					target.effective.networking.publicDomain,
				optional: true,
				action: {
					type: 'service',
					label: 'Open networking',
					tab: 'settings',
					section: 'networking'
				}
			},
			{
				id: 'variables',
				title: 'Add its variables',
				body: 'Anything your app reads from its environment, like API keys. Skip this if it needs none.',
				done: ({ target }) => !!target && Object.keys(target.effectiveVariables).length > 0,
				optional: true,
				action: { type: 'service', label: 'Open variables', tab: 'variables' }
			},
			{
				id: 'deploy',
				title: 'Deploy it',
				body: 'Click **Deploy** on the bar at the top of the canvas. The first build can take a few minutes. If it fails, its log says why.',
				done: (facts) => {
					const { target } = facts;
					// running, at the address the step before gave it
					const address = target?.effective.networking.publicDomain;
					return facts.running(target) && (!address || !!target?.applied?.networking.publicDomain);
				},
				action: { type: 'service', label: 'Watch the log', tab: 'deployments' }
			}
		],
		finish: 'Your app is running. Each push to its branch now deploys by itself.'
	},
	{
		id: 'connect-database',
		title: 'Add a database and connect it',
		summary: 'Give an app its database’s address and password without copying them.',
		topic: 'Data',
		keywords: ['postgres', 'postgresql', 'mysql', 'redis', 'mongo', 'mongodb', 'sql', 'storage'],
		docs: 'databases',
		about: isApp,
		suggest: (facts) => {
			const apps = facts.state.services.filter(isApp);
			return apps.length > 0 && !apps.some((svc) => facts.databaseOf(svc));
		},
		steps: [
			{
				id: 'add',
				title: 'Add a database',
				body: 'PostgreSQL suits most apps. For MySQL, Redis or MongoDB, right-click the canvas and choose **Database**.',
				done: (facts) => facts.databases.length > 0,
				action: { type: 'add', label: 'Add PostgreSQL', kind: 'postgres' }
			},
			{
				id: 'app',
				title: 'Choose the app that uses it',
				body: ({ state }) =>
					state.services.some(isApp)
						? 'Pick it from the list at the top of this guide.'
						: 'There’s no app here yet. Right-click the canvas to add one.',
				done: (facts) => facts.target !== null
			},
			{
				id: 'variable',
				title: 'Give the app its address',
				body: ({ databases: [db] }) => {
					const key = ADDRESS[db?.service.icon ?? ''] ?? 'DATABASE_URL';
					return `Add a variable called \`${key}\`, or whatever name your app reads, with this value: \`\${{${db?.service.name ?? 'Postgres'}.${key}}}\``;
				},
				done: (facts) => facts.databaseOf(facts.target) !== null,
				action: { type: 'service', label: 'Open variables', tab: 'variables' }
			},
			{
				id: 'deploy',
				title: 'Deploy both',
				body: 'Click **Deploy** on the bar at the top of the canvas.',
				done: (facts) =>
					facts.running(facts.target) &&
					facts.running(facts.databaseOf(facts.target, { deployed: true })),
				action: { type: 'service', label: 'Watch the log', tab: 'deployments' }
			}
		],
		finish: 'They’re connected. Set up backups before you store anything that matters.'
	},
	{
		id: 'backups',
		title: 'Set up backups and test a restore',
		summary: 'Back up a database or volume on a schedule, and prove it can be restored.',
		topic: 'Data',
		keywords: ['backup', 'restore', 'snapshot', 's3', 'bucket', 'disaster', 'recovery', 'schedule'],
		docs: 'backups',
		about: (svc) => svc.effective.volume.mountPath !== null,
		suggest: (facts) =>
			facts.state.services.some(
				(svc) => svc.applied?.volume.mountPath && facts.about(svc).volume?.backupSchedule === 'off'
			),
		steps: [
			{
				id: 'storage',
				title: 'Choose where backups go',
				body: 'Any S3-compatible bucket, on another machine than the data. An organization owner or admin sets this once, under **Settings → Backups**.',
				done: (facts) => facts.backupStorage,
				action: { type: 'page', label: 'Open settings', page: 'settings' }
			},
			{
				id: 'deploy',
				title: 'Deploy the service',
				body: ({ target }) =>
					target
						? 'Its volume is made on its first deploy.'
						: 'Pick a service with a volume at the top of this guide. Databases have one. For others, add a mount path under **Settings → Volume**.',
				done: (facts) => facts.volume !== null,
				action: { type: 'service', label: 'Open the service', tab: 'deployments' }
			},
			{
				id: 'schedule',
				title: 'Set a schedule',
				body: 'On its **Backups** tab, set **Schedule** to daily or weekly.',
				done: (facts) => (facts.volume?.backupSchedule ?? 'off') !== 'off',
				action: { type: 'service', label: 'Open backups', tab: 'backups' }
			},
			{
				id: 'backup',
				title: 'Make the first one',
				body: 'Click **Back up now**, and wait for it to finish.',
				done: (facts) => facts.backedUp,
				action: { type: 'service', label: 'Open backups', tab: 'backups' }
			},
			{
				id: 'verify',
				title: 'Test that it can be restored',
				body: 'Click **Verify** on the backup. It’s restored somewhere temporary and checked. Your running service isn’t touched.',
				done: (facts) => facts.drilled,
				action: { type: 'service', label: 'Open backups', tab: 'backups' }
			}
		],
		finish:
			'Backups now run by themselves, and the newest is tested every week. Keep a copy of Tramline’s `TRAMLINE_SECRET_KEY` off this server: no backup can be read without it.'
	},
	{
		id: 'custom-domain',
		title: 'Use your own domain',
		summary: 'Serve an app at a name like app.example.com, over HTTPS.',
		topic: 'Domains',
		keywords: [
			'dns',
			'https',
			'ssl',
			'tls',
			'certificate',
			'cloudflare',
			'url',
			'address',
			'cname'
		],
		docs: 'networking',
		about: isApp,
		suggest: (facts) =>
			facts.state.services.some(
				(svc) =>
					isApp(svc) &&
					svc.applied?.networking.publicDomain &&
					facts.about(svc).domains.length === 0
			),
		steps: [
			{
				id: 'port',
				title: 'Give the service a port',
				body: ({ target }) =>
					target
						? 'Set **Port** to the port it listens on.'
						: 'First pick a service at the top of this guide. Then set **Port** to the port it listens on.',
				done: ({ target }) => !!target && target.effective.networking.port !== null,
				action: {
					type: 'service',
					label: 'Open networking',
					tab: 'settings',
					section: 'networking'
				}
			},
			{
				id: 'add',
				title: 'Add the domain',
				body: 'Under **Custom domains**, enter the full name, such as `app.example.com`. If Tramline has a Cloudflare tunnel, it offers to publish through it.',
				done: (facts) => facts.domains.length > 0,
				action: {
					type: 'service',
					label: 'Open networking',
					tab: 'settings',
					section: 'networking'
				}
			},
			{
				id: 'dns',
				title: 'Point its DNS at Tramline',
				body: 'Add the records shown next to the domain, wherever you manage its DNS. New records can take a while to spread. Through a tunnel, Tramline does this for you.',
				done: (facts) => facts.domains.some((domain) => domain.status === 'verified'),
				action: {
					type: 'service',
					label: 'Show the records',
					tab: 'settings',
					section: 'networking'
				}
			},
			{
				id: 'deploy',
				title: 'Deploy',
				body: 'Click **Deploy** on the bar at the top of the canvas.',
				done: (facts) =>
					facts.running(facts.target) && facts.target?.applied?.networking.port != null,
				action: { type: 'service', label: 'Watch the log', tab: 'deployments' }
			}
		],
		finish: (facts) => {
			const domain = facts.domains.find((d) => d.status === 'verified');
			return `It’s live at \`https://${domain?.hostname ?? 'your domain'}\`. The certificate can take a minute the first time.`;
		}
	},
	{
		id: 'add-machine',
		title: 'Add a machine',
		summary: 'Run services on another server, at home or in a cloud. Needs an install admin.',
		topic: 'Machines',
		keywords: [
			'node',
			'server',
			'vps',
			'cloud',
			'scale',
			'capacity',
			'proxmox',
			'hetzner',
			'aws',
			'azure',
			'google',
			'gcp',
			'digitalocean',
			'gpu'
		],
		docs: 'nodes',
		// it's about the install more than this project, so only when someone looks for it
		suggest: () => false,
		steps: [
			{
				id: 'address',
				title: 'Give Tramline a public address',
				body: 'Machines in a cloud reach Tramline over the internet. On **Nodes**, click **+ Add** and choose **Public Access Tunnel**. Skip this for a machine on the same network.',
				done: (facts) => facts.publicAddress,
				optional: true,
				action: { type: 'page', label: 'Open Nodes', page: 'nodes' }
			},
			{
				id: 'add',
				title: 'Add the machine',
				body: 'On **Nodes**, click **+ Add** and choose your provider. Tramline then creates the machine for you. For one you already have, choose the manual machine and run the command it shows.',
				done: (facts) => facts.otherNodes.length > 0,
				action: { type: 'page', label: 'Open Nodes', page: 'nodes' }
			},
			{
				id: 'online',
				title: 'Wait for it to come online',
				body: 'A new cloud machine takes a few minutes to start, install Docker and join.',
				done: (facts) => facts.otherNodes.some((node) => node.online),
				action: { type: 'page', label: 'Open Nodes', page: 'nodes' }
			},
			{
				id: 'use',
				title: 'Run something on it',
				body: 'Tramline uses it for new deployments by itself. To choose, open a service’s **Settings**, set **Run on**, and deploy.',
				optional: true
			}
		],
		finish: 'The machine is ready, and Tramline can place services on it.'
	}
];
