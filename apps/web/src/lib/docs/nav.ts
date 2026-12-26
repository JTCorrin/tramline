/**
 * The documentation's sidebar, in reading order. Each slug is a file under the
 * repository's `docs/`, without `.md`; the same pages are read on GitHub.
 */
export const DOCS_NAV = [
	{
		title: 'Get started',
		pages: [
			{ slug: 'install', title: 'Install Tramline' },
			{ slug: 'agent-install', title: 'Install with an AI agent' },
			{ slug: 'first-deploy', title: 'Your first deploy' },
			{ slug: 'guides', title: 'Guides on the canvas' }
		]
	},
	{
		title: 'Deploy',
		pages: [
			{ slug: 'deploys', title: 'Deploy your code' },
			{ slug: 'github', title: 'GitHub' },
			{ slug: 'variables', title: 'Variables' },
			{ slug: 'environments', title: 'Environments and previews' },
			{ slug: 'service-settings', title: 'Service settings' },
			{ slug: 'networking', title: 'Networking and domains' },
			{ slug: 'public-ports', title: 'Public ports' },
			{ slug: 'builds', title: 'Builds' },
			{ slug: 'gpus', title: 'GPUs' }
		]
	},
	{
		title: 'Data',
		pages: [
			{ slug: 'databases', title: 'Databases' },
			{ slug: 'buckets', title: 'Buckets' },
			{ slug: 'backups', title: 'Backups' }
		]
	},
	{
		title: 'Templates',
		pages: [
			{ slug: 'templates', title: 'Templates' },
			{ slug: 'supabase', title: 'Supabase' },
			{ slug: 'mail', title: 'Mail server' }
		]
	},
	{
		title: 'Machines',
		pages: [
			{ slug: 'nodes', title: 'Add machines' },
			{ slug: 'public-access', title: 'A public address' },
			{ slug: 'node-maintenance', title: 'Look after a node' },
			{ slug: 'moving-services', title: 'Move services' },
			{ slug: 'pools', title: 'Node pools' },
			{ slug: 'costs', title: 'Costs and spot machines' }
		]
	},
	{
		title: 'Providers',
		pages: [
			{ slug: 'adapters/proxmox', title: 'Proxmox VE' },
			{ slug: 'adapters/hetzner', title: 'Hetzner Cloud' },
			{ slug: 'adapters/aws', title: 'Amazon Web Services' },
			{ slug: 'adapters/lightsail', title: 'AWS Lightsail' },
			{ slug: 'adapters/gcp', title: 'Google Cloud' },
			{ slug: 'adapters/azure', title: 'Microsoft Azure' },
			{ slug: 'adapters/digitalocean', title: 'DigitalOcean' },
			{ slug: 'adapters/linode', title: 'Linode' },
			{ slug: 'adapters/vultr', title: 'Vultr' },
			{ slug: 'adapters/lambda', title: 'Lambda' }
		]
	},
	{
		title: 'Run Tramline',
		pages: [
			{ slug: 'configuration', title: 'Settings' },
			{ slug: 'updating', title: 'Updates' },
			{ slug: 'recovery', title: 'Recover Tramline' },
			{ slug: 'monitoring', title: 'Logs, metrics and alerts' },
			{ slug: 'team', title: 'People and accounts' },
			{ slug: 'agents', title: 'AI agents and MCP' },
			{ slug: 'security', title: 'Security' }
		]
	}
] as const;

export type DocsSlug = (typeof DOCS_NAV)[number]['pages'][number]['slug'];

export const DOCS_PAGES: { slug: DocsSlug; title: string; section: string }[] = DOCS_NAV.flatMap(
	(section) => section.pages.map((page) => ({ ...page, section: section.title }))
);

/** The page about a compute provider, by its adapter's id; null for one without. */
export const providerDocs = (adapterId: string): DocsSlug | null =>
	DOCS_PAGES.find((page) => page.slug === `adapters/${adapterId}`)?.slug ?? null;
