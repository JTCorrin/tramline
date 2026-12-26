import { isIPv4 } from 'node:net';
import type { GuideSummary } from '@tramline/contracts';
import type { DocsSlug } from '../../docs/nav';
import { isPrivateAddress } from '../plain-http';
import type { ServiceState } from '../domain/state';
import type { Facts } from './facts';
import type { StepDefinition, Text } from './steps';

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
	steps: StepDefinition<Facts>[];
	finish: Text<Facts>;
}

const isMail = (svc: ServiceState) =>
	(svc.effective.networking.publicPorts ?? []).some((p) => p.port === 25);

/** What to call the machine its ports open on, which needs its name when there are two. */
const machineName = (facts: Facts) =>
	facts.forwarded && facts.front ? `**${facts.front.name}**` : 'the machine';

/** The address the internet reaches a guide's service at, as far as Tramline knows. */
const addressOf = (facts: Facts) => {
	const machine = facts.front;
	// its provider's word for it, or else where other nodes reach it, which can be on a LAN
	const known = [machine?.publicAddress, machine?.meshEndpoint?.replace(/:\d+$/, '')];
	const address = known.find((ip) => ip && isIPv4(ip) && !isPrivateAddress(ip));
	return address ? `\`${address}\`` : `${machineName(facts)}’s public IPv4 address`;
};
const mailName = (facts: Facts) => facts.domains[0]?.hostname ?? 'mail.example.com';

const isApp = (svc: ServiceState) => ['repo', 'image', 'empty'].includes(svc.service.kind);

/** The variable each kind of database offers its address in. */
const ADDRESS: Record<string, string> = {
	postgres: 'DATABASE_URL',
	mysql: 'MYSQL_URL',
	redis: 'REDIS_URL',
	mongo: 'MONGO_URL'
};

/**
 * The guides for a project's canvas, in the order they're offered. Write a step as one thing to do.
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
		id: 'mail-server',
		title: 'Run a mail server',
		summary: 'Email for your own domain, from an empty canvas to a message sent.',
		topic: 'Deploy',
		keywords: [
			'email',
			'smtp',
			'imap',
			'postfix',
			'dovecot',
			'webmail',
			'roundcube',
			'mailcow',
			'dkim',
			'spf',
			'dmarc',
			'mx'
		],
		docs: 'mail',
		about: isMail,
		suggest: (facts) => facts.state.services.some(isMail),
		steps: [
			{
				id: 'add',
				title: 'Add the mail server',
				body: 'Under **Run on**, choose a machine with a public IPv4 address that won’t change. A small VPS with 2 GB of memory is enough. To keep your mail at home instead, run it there and choose the VPS under **Ports open on**. Only an install admin can add it, because it opens ports to the internet.',
				done: (facts) => facts.target !== null,
				action: { type: 'template', label: 'Open the template', template: 'mail' }
			},
			{
				id: 'send',
				title: 'Check the machine may send mail',
				body: (facts) =>
					`Most providers block outgoing port 25 on new accounts. ${facts.forwarded ? `Your mail goes out from ${machineName(facts)}, so ask` : 'Ask'} their support to open it, or set \`RELAY_HOST\`, \`RELAY_USER\` and \`RELAY_PASSWORD\`${facts.forwarded ? ' on the `mail-out` service' : ''} to send through a relay. If it’s blocked, ${facts.forwarded ? 'that' : 'the'} service’s log says so.`,
				// behind another machine it always has one: the service that sends from there
				done: (facts) => !facts.forwarded && !!facts.target?.effectiveVariables.RELAY_HOST,
				tickable: true,
				action: { type: 'docs', label: 'Which providers block it', page: 'mail', anchor: 'sending' }
			},
			{
				id: 'point',
				title: 'Point its name at the machine',
				body: (facts) =>
					`Where you manage your domain’s DNS, add an \`A\` record for \`${mailName(facts)}\` with ${addressOf(facts)}. Don’t add an \`AAAA\` record, and at Cloudflare choose **DNS only**.`,
				done: (facts) => !!facts.certificate?.status.expiresAt,
				tickable: true
			},
			{
				id: 'prove',
				title: 'Prove the name is yours',
				body: 'Add the `TXT` record shown under **Custom domains** too, then click **Check now**.',
				done: (facts) => facts.domains.some((domain) => domain.status === 'verified'),
				action: {
					type: 'service',
					label: 'Show the record',
					tab: 'settings',
					section: 'networking'
				}
			},
			{
				id: 'edge',
				title: 'Let the certificate authority in',
				body: (facts) =>
					`Its certificate comes from Let’s Encrypt, which has to reach ${machineName(facts)} on port 80. On **Nodes**, open ${facts.forwarded ? 'it' : 'the machine'} and turn on **Edge**. If it has a firewall of its own, let port 80 through there.`,
				done: (facts) => !!facts.front?.edge,
				action: { type: 'page', label: 'Open Nodes', page: 'nodes' }
			},
			{
				id: 'deploy',
				title: 'Deploy it',
				body: 'Click **Deploy** on the bar at the top of the canvas. The mail server waits for its certificate, which takes a minute once the steps above are done. Its log says what it’s waiting for.',
				done: (facts) => facts.running(facts.target) && !!facts.certificate?.status.expiresAt,
				action: { type: 'service', label: 'Watch the log', tab: 'deployments' }
			},
			{
				id: 'records',
				title: 'Add the mail records',
				body: 'The service’s log lists them, under `DNS records`: `MX` brings mail here, and the three `TXT` records stop yours from being taken for spam.',
				action: { type: 'service', label: 'Show the log', tab: 'deployments' }
			},
			{
				id: 'reverse',
				title: 'Set the reverse DNS',
				body: (facts) =>
					`At ${machineName(facts)}’s provider, set the reverse DNS (or PTR) of ${addressOf(facts)} to \`${mailName(facts)}\`. Many mail servers refuse mail without it. If you send through a relay, tick this.`
			},
			{
				id: 'try',
				title: 'Send a message',
				body: 'Open the webmail service’s address, and sign in with your email address and the password shown when you added the template. Write to an address you have somewhere else, then reply from there.'
			},
			{
				id: 'backup',
				title: 'Back it up',
				body: 'Everyone’s mail is on this one machine. Click **Back up now**, and set a schedule.',
				done: (facts) => facts.backedUp,
				optional: true,
				action: { type: 'service', label: 'Open backups', tab: 'backups' }
			}
		],
		finish: (facts) =>
			`Your mail server is running. In a mail app, use \`${mailName(facts)}\` for both servers: IMAP on port 993 and SMTP on port 465, both with SSL/TLS.`
	}
];
