import type { GuideSummary } from '@tramline/contracts';
import { providerDocs, type DocsSlug } from '../../docs/nav';
import type { NodesFacts } from './nodes-facts';
import type { StepDefinition, Text } from './steps';

export interface NodesGuideDefinition extends Pick<
	GuideSummary,
	'title' | 'summary' | 'topic' | 'keywords'
> {
	id: string;
	docs: DocsSlug;
	/** It's about one of the machines. */
	machine?: boolean;
	/** Whether to offer it for what's on the canvas, before anyone searches. */
	suggest: (facts: NodesFacts) => boolean;
	steps: StepDefinition<NodesFacts>[];
	finish: Text<NodesFacts>;
}

type Step = StepDefinition<NodesFacts>;

const publicAddress: Step = {
	id: 'address',
	title: 'Give Tramline a public address',
	body: 'Machines in a cloud join Tramline over the internet. A Cloudflare tunnel does it without opening ports.',
	done: (facts) => facts.publicAddress,
	optional: true,
	action: { type: 'infra', label: 'Set up a tunnel', open: 'tunnel' }
};

interface Provider {
	adapter: string;
	/** As it's called in the middle of a sentence. */
	name: string;
	/** What it calls the machines it makes. */
	machine: string;
	keywords: string[];
	/** What to do at the provider first; each is one thing, with where in its docs page to read more. */
	prepare: { id: string; title: string; body: string; anchor: string }[];
	/** What to fill in to connect it. */
	connect: string;
	/** A size to start with. */
	size: string;
	/** The provider's machines are on your own network, so they need Tramline's address there. */
	local?: string;
	/** How long a machine takes to join. */
	wait?: string;
}

const CLOUD = ['vps', 'server', 'cloud', 'provider'];

const PROVIDERS: Provider[] = [
	{
		adapter: 'hetzner',
		name: 'Hetzner Cloud',
		machine: 'server',
		keywords: [...CLOUD, 'cx23', 'europe'],
		prepare: [
			{
				id: 'token',
				title: 'Create an API token',
				body: 'In the Hetzner Console, open a project, then **Security → API tokens → Generate API token**. Choose **Read & Write**, and copy it: it’s shown once.',
				anchor: 'a-project-and-a-token'
			}
		],
		connect: 'Paste the token, and click **Connect**.',
		size: 'a location such as **fsn1** and the size **cx23**'
	},
	{
		adapter: 'aws',
		name: 'AWS',
		machine: 'instance',
		keywords: [...CLOUD, 'amazon web services', 'ec2', 'iam'],
		prepare: [
			{
				id: 'policy',
				title: 'Create a policy',
				body: 'In AWS, go to **IAM → Policies → Create policy → JSON**. Paste the policy from the docs, and name it `tramline-nodes`. It limits what the key can touch.',
				anchor: 'an-access-key'
			},
			{
				id: 'key',
				title: 'Create a user and its key',
				body: 'Under **IAM → Users**, create `tramline` with that policy and no console access. Then open it, and under **Security credentials** choose **Create access key**. Copy both parts: the secret is shown once.',
				anchor: 'an-access-key'
			}
		],
		connect: 'Enter the access key ID and the secret access key, and click **Connect**.',
		size: 'a region such as **us-east-1** and the size **t3.micro**'
	},
	{
		adapter: 'lightsail',
		name: 'AWS Lightsail',
		machine: 'instance',
		keywords: [...CLOUD, 'aws', 'amazon', 'iam', 'fixed price'],
		prepare: [
			{
				id: 'policy',
				title: 'Create a policy',
				body: 'In AWS, go to **IAM → Policies → Create policy → JSON**. Paste the policy from the docs, and name it `tramline-lightsail`. It limits what the key can touch.',
				anchor: 'an-access-key'
			},
			{
				id: 'key',
				title: 'Create a user and its key',
				body: 'Under **IAM → Users**, create `tramline-lightsail` with that policy and no console access. Then open it, and under **Security credentials** choose **Create access key**. Copy both parts: the secret is shown once.',
				anchor: 'an-access-key'
			}
		],
		connect: 'Enter the access key ID and the secret access key, and click **Connect**.',
		size: 'a region such as **us-east-1** and the size **Nano**'
	},
	{
		adapter: 'gcp',
		name: 'Google Cloud',
		machine: 'VM',
		keywords: [...CLOUD, 'gcp', 'compute engine', 'service account'],
		prepare: [
			{
				id: 'apis',
				title: 'Turn on its APIs',
				body: 'In a project with billing, go to **APIs & Services → Library**. Enable the **Compute Engine API**, and the **Cloud Billing API** to see prices.',
				anchor: 'the-project'
			},
			{
				id: 'key',
				title: 'Create a service account key',
				body: 'Under **IAM & Admin → Service Accounts**, create `tramline` with the roles **Compute Instance Admin (v1)** and **Compute Security Admin**. Then open it, and under **Keys** add a new **JSON** key. A file downloads.',
				anchor: 'a-service-account-key'
			}
		],
		connect: 'Load the JSON file, and click **Connect**. Then delete the file.',
		size: 'a region such as **us-central1** and the size **e2-micro**'
	},
	{
		adapter: 'azure',
		name: 'Microsoft Azure',
		machine: 'VM',
		keywords: [...CLOUD, 'entra'],
		prepare: [
			{
				id: 'app',
				title: 'Register an app',
				body: 'In **Microsoft Entra ID → App registrations**, register `tramline`. Copy its **Application (client) ID** and **Directory (tenant) ID**. Under **Certificates & secrets**, add a client secret and copy its **Value**, not its ID.',
				anchor: 'an-app-registration'
			},
			{
				id: 'role',
				title: 'Give the app access',
				body: 'Open your subscription, and copy its ID. Under **Access control (IAM) → Add role assignment**, give `tramline` the role **Contributor**.',
				anchor: 'an-app-registration'
			}
		],
		connect:
			'Fill in the tenant ID, client ID, client secret and subscription ID, and click **Connect**.',
		size: 'a region such as **eastus** and the size **Standard_B1s**'
	},
	{
		adapter: 'digitalocean',
		name: 'DigitalOcean',
		machine: 'Droplet',
		keywords: [...CLOUD, 'droplet'],
		prepare: [
			{
				id: 'token',
				title: 'Create an API token',
				body: 'In DigitalOcean, go to **API → Tokens → Generate New Token**. Choose **Full Access**, or the scopes listed in the docs. Copy it: it’s shown once.',
				anchor: 'a-token'
			}
		],
		connect: 'Paste the token, and click **Connect**.',
		size: 'a region such as **nyc3** and the size **s-1vcpu-1gb**'
	},
	{
		adapter: 'linode',
		name: 'Linode',
		machine: 'Linode',
		keywords: [...CLOUD, 'akamai', 'nanode'],
		prepare: [
			{
				id: 'token',
				title: 'Create an access token',
				body: 'In Cloud Manager, open your profile menu, then **API Tokens → Create a Personal Access Token**. Set **Linodes** and **Firewalls** to **Read/Write**, and the rest to **No Access**. Copy it: it’s shown once.',
				anchor: 'a-personal-access-token'
			}
		],
		connect: 'Paste the token, and click **Connect**.',
		size: 'a region such as **us-east** and the size **Nanode 1GB**'
	},
	{
		adapter: 'vultr',
		name: 'Vultr',
		machine: 'instance',
		keywords: CLOUD,
		prepare: [
			{
				id: 'key',
				title: 'Create an API key',
				body: 'In the Vultr portal, open **Account → API**, enable the API and copy the key. Under **Access Control**, allow only the public address Tramline connects from: the key can do anything your account can.',
				anchor: 'an-api-key'
			}
		],
		connect: 'Paste the key, and click **Connect**.',
		size: 'a region such as **ewr** and the size **vc2-1c-1gb**'
	},
	{
		adapter: 'lambda',
		name: 'Lambda',
		machine: 'GPU instance',
		keywords: [...CLOUD, 'gpu', 'nvidia', 'ai', 'cuda'],
		prepare: [
			{
				id: 'key',
				title: 'Create an API key',
				body: 'In the Lambda Cloud dashboard, open **API keys** and create one named `tramline`. Copy it: it’s shown once.',
				anchor: 'an-api-key'
			}
		],
		connect: 'Paste the key, and click **Connect**.',
		size: 'a region and a size. Only what Lambda has free right now is listed, with its price: these cost money for as long as they run',
		wait: 'GPU instances can take 15 minutes to boot and join.'
	},
	{
		adapter: 'proxmox',
		name: 'Proxmox VE',
		machine: 'VM',
		keywords: ['pve', 'homelab', 'home', 'server', 'vm', 'provider', 'cluster', 'virtual'],
		prepare: [
			{
				id: 'template',
				title: 'Make a cloud-init template',
				body: 'New VMs are copies of a template. The docs have the commands to run on your Proxmox host.',
				anchor: 'quick-start'
			},
			{
				id: 'token',
				title: 'Create an API token',
				body: 'Run the commands from the docs on the host. Keep the token’s value, which is shown once, and the certificate they print.',
				anchor: 'quick-start'
			}
		],
		connect:
			'Enter the host’s URL, the token `tramline@pve!tramline` and its value, the certificate and the template’s ID (`9000` in the docs), and click **Connect**.',
		size: 'a host and the size **Small**',
		local:
			'The VMs can’t reach `localhost`. Set `TRAMLINE_URL` to Tramline’s address on your network, such as `http://192.168.1.20:3000`, in the `.env` next to its `docker-compose.yml`. Then run `docker compose up -d` there.'
	}
];

function providerGuide(provider: Provider): NodesGuideDefinition {
	const { adapter, name, machine } = provider;
	const docs = providerDocs(adapter)!;
	const connected = (facts: NodesFacts) => facts.accounts(adapter).length > 0;
	return {
		id: `provider-${adapter}`,
		title: `Add a machine on ${name}`,
		summary: `Connect your ${name} account, and let Tramline create the ${machine}.`,
		topic: 'Providers',
		keywords: ['connect', 'machine', 'node', adapter, machine, ...provider.keywords],
		docs,
		// connected, but nothing there yet: the next thing to do
		suggest: (facts) => {
			if (!connected(facts)) return false;
			const { machines, pending } = facts.made(adapter);
			return !machines.length && !pending;
		},
		steps: [
			...provider.prepare.map((step): Step => ({
				id: step.id,
				title: step.title,
				body: step.body,
				done: connected,
				tickable: true,
				action: { type: 'docs', label: 'Show me how', page: docs, anchor: step.anchor }
			})),
			provider.local
				? {
						id: 'address',
						title: 'Check that VMs can reach Tramline',
						body: provider.local,
						done: (facts) => facts.made(adapter).machines.length > 0,
						tickable: true
					}
				: publicAddress,
			{
				id: 'connect',
				title: 'Connect your account',
				body: provider.connect,
				done: connected,
				action: { type: 'infra', label: `Connect ${name}`, open: 'provider', adapter }
			},
			{
				id: 'machine',
				title: `Create the ${machine}`,
				body: `Name it, and pick ${provider.size}. Then click **Create machine**.`,
				done: (facts) => {
					const { machines, pending } = facts.made(adapter);
					return machines.length > 0 || pending;
				},
				action: { type: 'infra', label: 'Create a machine', open: 'machine', adapter }
			},
			{
				id: 'online',
				title: 'Wait for it to join',
				body: `${provider.wait ?? 'It takes a few minutes to boot, install Docker and join.'} If it doesn’t, it probably can’t reach Tramline: ${provider.local ? 'check the address above' : 'check that the tunnel says **Connected**'}.`,
				done: (facts) => facts.made(adapter).machines.some((m) => facts.online(m))
			}
		],
		finish: `Your ${machine} is ready, and Tramline can place services on it. To choose where one runs, set **Run on** in its **Settings**. If you remove the machine here, Tramline deletes it at ${name} too.`
	};
}

/**
 * The guides for the Nodes canvas, in the order they're offered. Write them as
 * the ones in `guides.ts`.
 */
export const NODES_GUIDES: NodesGuideDefinition[] = [
	{
		id: 'public-address',
		title: 'Give Tramline a public address',
		summary: 'Let machines in a cloud reach Tramline at home, without opening ports.',
		topic: 'Machines',
		keywords: ['tunnel', 'cloudflare', 'public', 'access', 'internet', 'https', 'nat', 'home'],
		docs: 'public-access',
		suggest: (facts) => !facts.publicAddress,
		steps: [
			{
				id: 'token',
				title: 'Create a Cloudflare token',
				body: 'You need a domain on Cloudflare; the free plan is fine. There, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**.',
				done: (facts) => facts.tunnel,
				tickable: true,
				action: {
					type: 'docs',
					label: 'Show me how',
					page: 'public-access',
					anchor: 'tramline-runs-at-home-or-on-a-private-network'
				}
			},
			{
				id: 'tunnel',
				title: 'Create the tunnel',
				body: 'Paste the token, then choose a name such as `tramline` and your domain. Run the connector on a machine that’s always on.',
				done: (facts) => facts.publicAddress,
				action: { type: 'infra', label: 'Set up a tunnel', open: 'tunnel' }
			},
			{
				id: 'connected',
				title: 'Check that it’s connected',
				body: 'The tunnel on this canvas should say **Connected** after a minute or so. Machines can’t join until it does.',
				done: (facts) =>
					facts.publicAddress && facts.others.some((m) => m.adapterAccountId && facts.online(m)),
				tickable: true
			}
		],
		finish:
			'Machines anywhere can now join. Only what they need is public: the dashboard can’t be reached through the tunnel.'
	},
	{
		id: 'add-machine',
		title: 'Add a machine you already have',
		summary: 'Join a server at home, or a VPS from any provider, with one command.',
		topic: 'Machines',
		keywords: ['node', 'server', 'vps', 'manual', 'join', 'existing', 'linux', 'home', 'command'],
		docs: 'nodes',
		suggest: (facts) => !facts.others.length,
		steps: [
			{
				...publicAddress,
				body: 'It has to reach Tramline to join. Skip this if it’s on the same network.'
			},
			{
				id: 'join',
				title: 'Run the join command on it',
				body: 'It needs Linux and Docker. Name it, and run the command Tramline shows on that machine.',
				done: (facts) => facts.others.some((m) => !m.adapterAccountId),
				action: { type: 'infra', label: 'Get the command', open: 'machine', adapter: 'manual' }
			},
			{
				id: 'online',
				title: 'Wait for it to come online',
				body: 'It shows up on this canvas within a minute. If it doesn’t, the command’s output says why.',
				done: (facts) => facts.others.some((m) => !m.adapterAccountId && facts.online(m))
			}
		],
		finish:
			'It’s ready, and Tramline can place services on it. To choose where one runs, set **Run on** in its **Settings**.'
	},
	{
		id: 'node-pool',
		title: 'Add and remove machines automatically',
		summary: 'Let a pool create a machine when one is needed, and delete it when it’s idle.',
		topic: 'Machines',
		keywords: [
			'pool',
			'autoscale',
			'autoscaling',
			'scale',
			'grow',
			'shrink',
			'elastic',
			'capacity'
		],
		docs: 'pools',
		suggest: (facts) => facts.accounts().length > 0 && !facts.hasPool,
		steps: [
			{
				id: 'connect',
				title: 'Connect a provider',
				body: 'A pool’s machines come from one of your accounts. If you have none yet, add the guide for your provider: it goes through it step by step.',
				done: (facts) => facts.accounts().length > 0,
				action: { type: 'infra', label: 'Choose a provider', open: 'add' }
			},
			{
				id: 'pool',
				title: 'Create the pool',
				body: 'Pick a region and up to five sizes; it makes the cheapest that fits. Set a maximum, and a monthly cap on what it may spend.',
				done: (facts) => facts.hasPool,
				action: { type: 'infra', label: 'New node pool', open: 'pool' }
			}
		],
		finish:
			'When a deployment has nowhere to run, the pool makes a machine for it. Once a machine has run nothing for 15 minutes, it’s deleted.'
	},
	{
		id: 'empty-machine',
		title: 'Move everything off a machine',
		summary: 'Empty a machine to restart, replace or remove it, with data moved safely.',
		topic: 'Machines',
		keywords: [
			'drain',
			'cordon',
			'move',
			'migrate',
			'maintenance',
			'remove',
			'replace',
			'evacuate'
		],
		docs: 'moving-services',
		machine: true,
		suggest: () => false,
		steps: [
			{
				id: 'elsewhere',
				title: 'Have somewhere to move to',
				body: 'Another machine has to be online, with room for what runs on this one.',
				done: (facts) =>
					facts.machines.some((m) => m.id !== facts.target?.id && !m.cordoned && facts.online(m)),
				action: { type: 'infra', label: 'Add a machine', open: 'add' }
			},
			{
				id: 'drain',
				title: 'Drain it',
				body: ({ target }) =>
					`${target ? '' : 'First pick the machine at the top of this guide. '}Services without data move with no downtime. Those with data stay unless you turn on **Also move services with data** and choose where: each stops while its data is copied.`,
				done: ({ target }) => !!target?.draining,
				action: { type: 'infra', label: 'Drain…', open: 'drain' }
			},
			{
				id: 'empty',
				title: 'Wait until it’s empty',
				body: 'Its panel shows each move, and how far the copying has got. If a move fails, the service starts again where it was.',
				done: (facts) => !!facts.target?.draining && facts.empty(facts.target),
				action: { type: 'infra', label: 'Show its moves', open: 'inspect' }
			}
		],
		finish: ({ target }) =>
			`Nothing runs on **${target?.name ?? 'it'}** now. Work on it, or remove it. To use it again, right-click it and choose **Uncordon**.`
	},
	...PROVIDERS.map(providerGuide)
];
