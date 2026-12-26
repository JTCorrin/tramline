import { describe, expect, it, vi } from 'vitest';
import { createClient, type TramlineClient } from './index';

/** Every client method and the request it must produce. */
const ROUTES: [string, (c: TramlineClient) => Promise<unknown>, string][] = [
	['projects.getAll', (c) => c.projects.getAll(), 'GET /projects'],
	[
		'environments.getAll',
		(c) => c.environments.getAll({ projectId: 'p' }),
		'GET /environments?projectId=p'
	],
	['environments.get', (c) => c.environments.get('e'), 'GET /environments/e'],
	[
		'environments.create',
		(c) => c.environments.create({ projectId: 'p', name: 'staging' }),
		'POST /environments'
	],
	[
		'environments.update',
		(c) => c.environments.update('e', { name: 'qa' }),
		'PATCH /environments/e'
	],
	['environments.remove', (c) => c.environments.remove('e'), 'DELETE /environments/e'],
	['environments.canvas', (c) => c.environments.canvas('e'), 'GET /environments/e/canvas'],
	['guides.list', (c) => c.guides.list(), 'GET /guides'],
	['guides.list for a canvas', (c) => c.guides.list('e'), 'GET /guides?environmentId=e'],
	['guides.add', (c) => c.guides.add('e', { guide: 'backups' }), 'POST /environments/e/guides'],
	[
		'guides.update',
		(c) => c.guides.update('e', 'g', { position: { x: 1, y: 2 } }),
		'PATCH /environments/e/guides/g'
	],
	['guides.remove', (c) => c.guides.remove('e', 'g'), 'DELETE /environments/e/guides/g'],
	['nodesGuides.list', (c) => c.nodesGuides.list(), 'GET /guides?canvas=nodes'],
	['nodesGuides.getAll', (c) => c.nodesGuides.getAll(), 'GET /nodes/guides'],
	['nodesGuides.add', (c) => c.nodesGuides.add({ guide: 'add-machine' }), 'POST /nodes/guides'],
	[
		'nodesGuides.update',
		(c) => c.nodesGuides.update('g', { nodeId: 'n' }),
		'PATCH /nodes/guides/g'
	],
	['nodesGuides.remove', (c) => c.nodesGuides.remove('g'), 'DELETE /nodes/guides/g'],
	['docs.list', (c) => c.docs.list(), 'GET /docs'],
	['docs.search', (c) => c.docs.search('backups'), 'GET /docs/search?q=backups'],
	['docs.get', (c) => c.docs.get('adapters/hetzner'), 'GET /docs/pages/adapters/hetzner'],
	['environments.costs', (c) => c.environments.costs('e'), 'GET /environments/e/costs'],
	['projects.costs', (c) => c.projects.costs('p'), 'GET /projects/p/costs'],
	['templates.list', (c) => c.templates.list(), 'GET /templates'],
	['updates.status', (c) => c.updates.status(), 'GET /updates'],
	['updates.check', (c) => c.updates.check(), 'POST /updates/check'],
	['updates.install', (c) => c.updates.install({ version: '0.2.0' }), 'POST /updates'],
	['templates.get', (c) => c.templates.get('t'), 'GET /templates/t'],
	['templates.source', (c) => c.templates.source('t'), 'GET /templates/t/source'],
	['templates.remove', (c) => c.templates.remove('t'), 'DELETE /templates/t'],
	[
		'templates.save',
		(c) =>
			c.templates.save({
				id: 't',
				version: 1,
				name: 'T',
				tagline: 't',
				description: '',
				icon: 'layers',
				services: []
			}),
		'POST /templates'
	],
	[
		'templates.export',
		(c) => c.templates.export('e', { id: 't', name: 'T', tagline: 't' }),
		'POST /environments/e/template'
	],
	[
		'templates.install',
		(c) => c.templates.install('p', { template: 't' }),
		'POST /projects/p/templates'
	],
	['environments.changes', (c) => c.environments.changes('e'), 'GET /environments/e/changes'],
	['environments.discard', (c) => c.environments.discard('e'), 'DELETE /environments/e/changes'],
	['environments.deploy', (c) => c.environments.deploy('e'), 'POST /environments/e/deploy'],
	['services.get', (c) => c.services.get('s'), 'GET /services/s'],
	[
		'services.create',
		(c) => c.services.create({ projectId: 'p', kind: 'empty' }),
		'POST /services'
	],
	['services.update', (c) => c.services.update('s', { name: 'api' }), 'PATCH /services/s'],
	['services.remove', (c) => c.services.remove('s'), 'DELETE /services/s'],
	[
		'services.remove (confirmed)',
		(c) => c.services.remove('s', { confirm: 'My Files' }),
		'DELETE /services/s?confirm=My%20Files'
	],
	['services.bucket', (c) => c.services.bucket('s', 'e'), 'GET /services/s/bucket?environmentId=e'],
	['services.mail', (c) => c.services.mail('s', 'e'), 'GET /services/s/mail?environmentId=e'],
	[
		'services.changeMail',
		(c) => c.services.changeMail('s', 'e', { action: 'remove', address: 'ann@example.com' }),
		'PATCH /services/s/mail?environmentId=e'
	],
	['services.config', (c) => c.services.config('s', 'e'), 'GET /services/s/config?environmentId=e'],
	[
		'metrics.service',
		(c) => c.metrics.service('s', 'e', '24h'),
		'GET /services/s/metrics?environmentId=e&range=24h'
	],
	['metrics.node', (c) => c.metrics.node('n'), 'GET /nodes/n/metrics?range=1h'],
	['metrics.alerts', (c) => c.metrics.alerts(), 'GET /alerts'],
	[
		'metrics.security',
		(c) => c.metrics.security('s', 'e'),
		'GET /services/s/security?environmentId=e'
	],
	['metrics.ssh', (c) => c.metrics.ssh('n'), 'GET /nodes/n/ssh'],
	[
		'metrics.traffic',
		(c) => c.metrics.traffic('s', { environmentId: 'e', range: '1h', status: '4xx', path: '' }),
		'GET /services/s/traffic?environmentId=e&range=1h&status=4xx'
	],
	[
		'variables.getAll (service)',
		(c) => c.variables.getAll({ environmentId: 'e', serviceId: 's' }),
		'GET /variables?environmentId=e&serviceId=s'
	],
	[
		'variables.stage',
		(c) => c.variables.stage({ environmentId: 'e', set: { A: '1' } }),
		'PATCH /variables'
	],
	['deployments.get', (c) => c.deployments.get('d'), 'GET /deployments/d'],
	['deployments.redeploy', (c) => c.deployments.redeploy('d'), 'POST /deployments/d/redeploy'],
	[
		'deployments.redeploy rebuild',
		(c) => c.deployments.redeploy('d', { rebuild: true }),
		'POST /deployments/d/redeploy'
	],
	['deployments.remove', (c) => c.deployments.remove('d'), 'POST /deployments/d/remove'],
	['nodes.getAll', (c) => c.nodes.getAll(), 'GET /nodes'],
	['install.claim', (c) => c.install.claim('tlsetup_x'), 'POST /install/claim'],
	['invites.getAll', (c) => c.invites.getAll(), 'GET /invites'],
	['invites.create', (c) => c.invites.create('member'), 'POST /invites'],
	['invites.revoke', (c) => c.invites.revoke('inv_1'), 'DELETE /invites/inv_1'],
	['install.admins', (c) => c.install.admins(), 'GET /install/admins'],
	['install.grant', (c) => c.install.grant('a@b.c'), 'POST /install/admins'],
	['install.revoke', (c) => c.install.revoke('user_1'), 'DELETE /install/admins/user_1'],
	['nodes.join', (c) => c.nodes.join({ name: 'box' }), 'POST /nodes'],
	['nodes.update', (c) => c.nodes.update('node_1', { cordoned: true }), 'PATCH /nodes/node_1'],
	['nodes.drain', (c) => c.nodes.drain('node_1'), 'POST /nodes/node_1/drain'],
	['pools.getAll', (c) => c.pools.getAll(), 'GET /node-pools'],
	['pools.update', (c) => c.pools.update('pool_1', { maxNodes: 2 }), 'PATCH /node-pools/pool_1'],
	['pools.remove', (c) => c.pools.remove('pool_1'), 'DELETE /node-pools/pool_1'],
	[
		'adapters.leftovers',
		(c) => c.adapters.leftovers('acct_1'),
		'GET /adapter-accounts/acct_1/leftovers'
	],
	['nodes.updateAgent', (c) => c.nodes.updateAgent('node_1'), 'POST /nodes/node_1/agent-update'],
	[
		'nodes.resizeDisk',
		(c) => c.nodes.resizeDisk('node_1', { sizeGb: 50 }),
		'POST /nodes/node_1/disk'
	],
	['nodes.remove', (c) => c.nodes.remove('node_1'), 'DELETE /nodes/node_1'],
	['adapters.getAll', (c) => c.adapters.getAll(), 'GET /adapters'],
	['publicAccess.get', (c) => c.publicAccess.get(), 'GET /public-access'],
	[
		'publicAccess.cloudflareZones',
		(c) => c.publicAccess.cloudflareZones({ apiToken: 't' }),
		'POST /public-access/cloudflare/zones'
	],
	[
		'publicAccess.createTunnel',
		(c) =>
			c.publicAccess.createTunnel({
				apiToken: 't',
				zoneId: 'z',
				subdomain: 'tramline',
				originUrl: 'http://localhost:3000',
				nodeId: null
			}),
		'POST /public-access/tunnel'
	],
	[
		'publicAccess.updateTunnel',
		(c) => c.publicAccess.updateTunnel({ nodeId: 'n' }),
		'PATCH /public-access/tunnel'
	],
	[
		'publicAccess.removeTunnel',
		(c) => c.publicAccess.removeTunnel({ force: true }),
		'DELETE /public-access/tunnel?force=true'
	],
	[
		'publicAccess.connector',
		(c) => c.publicAccess.connector(),
		'POST /public-access/tunnel/connector'
	],
	['adapters.accounts', (c) => c.adapters.accounts(), 'GET /adapter-accounts'],
	[
		'adapters.connect',
		(c) => c.adapters.connect({ adapter: 'proxmox', name: 'lab', credentials: {} }),
		'POST /adapter-accounts'
	],
	[
		'adapters.updateAccount',
		(c) => c.adapters.updateAccount('acct_1', { name: 'lab' }),
		'PATCH /adapter-accounts/acct_1'
	],
	[
		'adapters.removeAccount',
		(c) => c.adapters.removeAccount('acct_1'),
		'DELETE /adapter-accounts/acct_1'
	],
	['adapters.test', (c) => c.adapters.test('acct_1'), 'POST /adapter-accounts/acct_1/test'],
	['adapters.regions', (c) => c.adapters.regions('acct_1'), 'GET /adapter-accounts/acct_1/regions'],
	[
		'adapters.storageRegions',
		(c) => c.adapters.storageRegions('acct_1'),
		'GET /adapter-accounts/acct_1/storage-regions'
	],
	[
		'adapters.offers',
		(c) => c.adapters.offers('acct_1', 'eu central'),
		'GET /adapter-accounts/acct_1/regions/eu%20central/offers'
	],
	[
		'adapters.provision',
		(c) => c.adapters.provision({ account: 'acct_1', name: 'box', region: 'r', offer: 'o' }),
		'POST /nodes/provision'
	],
	[
		'adapters.placement',
		(c) => c.adapters.placement({ vcpus: 2, memoryMb: 4096 }),
		'POST /placement'
	],
	['adapters.provisioning', (c) => c.adapters.provisioning(), 'GET /nodes/provisioning'],
	['adapters.cancel', (c) => c.adapters.cancel('join_1'), 'DELETE /nodes/provisioning/join_1'],
	['github.status', (c) => c.github.status(), 'GET /github'],
	['github.manifest', (c) => c.github.manifest('acme'), 'POST /github/manifest'],
	['github.repos', (c) => c.github.repos(), 'GET /github/repos'],
	['github.disconnect', (c) => c.github.disconnect('42'), 'DELETE /github/installations/42'],
	['deployments.runs', (c) => c.deployments.runs('dep_1'), 'GET /deployments/dep_1/runs'],
	['deployments.runNow', (c) => c.deployments.runNow('dep_1'), 'POST /deployments/dep_1/runs'],
	['backups.storage', (c) => c.backups.storage(), 'GET /backup-storage'],
	[
		'backups.saveStorage',
		(c) =>
			c.backups.saveStorage({
				endpoint: 'https://s3.example.com',
				bucket: 'b',
				accessKeyId: 'k',
				secretAccessKey: 's'
			}),
		'PUT /backup-storage'
	],
	['backups.removeStorage', (c) => c.backups.removeStorage(), 'DELETE /backup-storage'],
	['backups.testStorage', (c) => c.backups.testStorage(), 'POST /backup-storage/test'],
	[
		'backups.volumes',
		(c) => c.backups.volumes({ serviceId: 's', environmentId: 'e' }),
		'GET /volumes?serviceId=s&environmentId=e'
	],
	[
		'backups.updateVolume',
		(c) => c.backups.updateVolume('vol_1', { backupSchedule: 'daily' }),
		'PATCH /volumes/vol_1'
	],
	['backups.getAll', (c) => c.backups.getAll({ volumeId: 'vol_1' }), 'GET /backups?volumeId=vol_1'],
	['backups.create', (c) => c.backups.create('vol_1'), 'POST /backups'],
	['backups.remove', (c) => c.backups.remove('bak_1'), 'DELETE /backups/bak_1'],
	['backups.restore', (c) => c.backups.restore('bak_1'), 'POST /backups/bak_1/restore'],
	['backups.verify', (c) => c.backups.verify('bak_1'), 'POST /backups/bak_1/verify'],
	[
		'domains.getAll',
		(c) => c.domains.getAll({ serviceId: 's', environmentId: 'e' }),
		'GET /domains?serviceId=s&environmentId=e'
	],
	[
		'domains.create',
		(c) => c.domains.create({ serviceId: 's', environmentId: 'e', hostname: 'app.example.com' }),
		'POST /domains'
	],
	[
		'data.tables',
		(c) => c.data.tables({ serviceId: 's', environmentId: 'e' }),
		'GET /data/tables?serviceId=s&environmentId=e'
	],
	[
		'data.rows',
		(c) => c.data.rows({ serviceId: 's', environmentId: 'e', schema: 'public', table: 'notes' }),
		'GET /data/rows?serviceId=s&environmentId=e&schema=public&table=notes&offset=0'
	],
	[
		'deployments.logs',
		(c) => c.deployments.logs('dep_1', 50),
		'GET /deployments/dep_1/logs?format=json&tail=50'
	],
	['oidc.trust', (c) => c.oidc.trust(), 'GET /oidc/trust'],
	[
		'oidc.createTrust',
		(c) =>
			c.oidc.createTrust({
				repository: 'acme/api',
				refPattern: null,
				environment: null,
				scopes: ['deploy']
			}),
		'POST /oidc/trust'
	],
	['oidc.removeTrust', (c) => c.oidc.removeTrust('trs_1'), 'DELETE /oidc/trust/trs_1'],
	['oidc.exchangeGitHub', (c) => c.oidc.exchangeGitHub('jwt'), 'POST /oidc/github'],
	[
		'services.deploy',
		(c) => c.services.deploy('svc_1', { environmentId: 'env_1', commit: 'abc1234' }),
		'POST /services/svc_1/deploy'
	],
	['services.open', (c) => c.services.open('svc_1', 'env_1'), 'POST /services/svc_1/open'],
	['tokens.getAll', (c) => c.tokens.getAll(), 'GET /tokens'],
	[
		'tokens.create',
		(c) => c.tokens.create({ name: 'ci', scopes: ['deploy'], expiresInDays: 30 }),
		'POST /tokens'
	],
	['tokens.revoke', (c) => c.tokens.revoke('tok_1'), 'DELETE /tokens/tok_1'],
	['tokens.auditLog', (c) => c.tokens.auditLog(), 'GET /audit-log'],
	['domains.remove', (c) => c.domains.remove('dom_1'), 'DELETE /domains/dom_1'],
	['domains.verify', (c) => c.domains.verify('dom_1'), 'POST /domains/dom_1/verify'],
	[
		'deployments.getAll',
		(c) => c.deployments.getAll({ serviceId: 's', environmentId: 'e' }),
		'GET /deployments?serviceId=s&environmentId=e'
	]
];

describe('client routes', () => {
	it.each(ROUTES)('%s', async (_, call, expected) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
		await call(createClient({ baseUrl: '/api/v1', fetch }));
		const [url, init] = fetch.mock.calls[0]!;
		expect(`${init?.method} ${url}`).toBe(expected.replace(' /', ' /api/v1/'));
	});

	it('exposes the logs stream path', () => {
		expect(createClient({ baseUrl: '/api/v1' }).deployments.logsPath('d')).toBe(
			'/deployments/d/logs'
		);
	});

	it('uses the global fetch when none is passed', async () => {
		const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json([]));
		await createClient({ baseUrl: '/api/v1' }).projects.getAll();
		expect(spy).toHaveBeenCalledOnce();
		spy.mockRestore();
	});
});
