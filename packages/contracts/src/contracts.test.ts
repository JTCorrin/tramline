import { describe, expect, it } from 'vitest';
import {
	CIDR,
	PRIVATE_CIDR,
	Hostname,
	SaveBackupStorage,
	VolumeConfig,
	CreateApiToken,
	CreateOidcTrust,
	CreateProject,
	CreatePublicTunnel,
	CreateService,
	DEFAULT_SERVICE_CONFIG,
	EntityId,
	InstallTemplate,
	ListCloudflareZones,
	MAX_SCAN_FINDINGS,
	MESH_ENDPOINT,
	ScanResult,
	ServiceConfigPatch,
	ServiceFile,
	ServiceSource,
	Template,
	TemplateService,
	StageVariables,
	UpdateNode,
	UpdateNodePool,
	CreateNodePool,
	UpdateProject,
	UpdatePublicTunnel,
	Variable,
	isLimited,
	mergeConfig,
	parseReferences,
	replaceReferences,
	reservedPort,
	webPort
} from './index';

describe('variable references', () => {
	it('parses self, shared and cross-service references, tolerating spaces', () => {
		expect(parseReferences('postgres://${{PGUSER}}@${{ Postgres.HOST }}:${{shared.PORT}}')).toEqual(
			[
				{ namespace: null, key: 'PGUSER' },
				{ namespace: 'Postgres', key: 'HOST' },
				{ namespace: 'shared', key: 'PORT' }
			]
		);
	});

	it('ignores malformed references', () => {
		expect(parseReferences('${PLAIN} ${{ }} ${{1BAD}} {{X}}')).toEqual([]);
	});

	it('replaces references and blanks unknown ones', () => {
		const lookup = ({ namespace, key }: { namespace: string | null; key: string }) =>
			namespace === 'shared' && key === 'A' ? 'one' : undefined;
		expect(replaceReferences('[${{shared.A}}|${{shared.B}}]', lookup)).toBe('[one|]');
	});
});

describe('mergeConfig', () => {
	it('merges sections shallowly and leaves the base untouched', () => {
		const merged = mergeConfig(DEFAULT_SERVICE_CONFIG, {
			deploy: { replicas: 3 },
			networking: { publicDomain: true }
		});
		expect(merged.deploy).toEqual({ ...DEFAULT_SERVICE_CONFIG.deploy, replicas: 3 });
		expect(merged.networking.publicDomain).toBe(true);
		expect(DEFAULT_SERVICE_CONFIG.deploy.replicas).toBe(1);
	});

	it('distinguishes clearing the source from leaving it alone', () => {
		const withImage = mergeConfig(DEFAULT_SERVICE_CONFIG, {
			source: { type: 'image', image: 'nginx' }
		});
		expect(mergeConfig(withImage, {}).source).toEqual({ type: 'image', image: 'nginx' });
		expect(mergeConfig(withImage, { source: null }).source).toBeNull();
	});
});

describe('schemas', () => {
	it('trims project names and rejects empty ones', () => {
		expect(CreateProject.parse({ name: '  Shop ' }).name).toBe('Shop');
		expect(CreateProject.safeParse({ name: '   ' }).success).toBe(false);
		expect(UpdateProject.parse({ description: null })).toEqual({ description: null });
	});

	it('validates service names', () => {
		const base = { projectId: 'prj_1', kind: 'empty' as const };
		expect(CreateService.safeParse({ ...base, name: 'api-2_x' }).success).toBe(true);
		expect(CreateService.safeParse({ ...base, name: 'has space' }).success).toBe(false);
		expect(CreateService.safeParse({ ...base, name: '-leading' }).success).toBe(false);
	});

	it('represents sealed variables without their value', () => {
		expect(Variable.parse({ key: 'K', value: null, sealed: true, staged: null })).toMatchObject({
			value: null
		});
		expect(Variable.safeParse({ key: 'K', value: null, staged: null }).success).toBe(false);
	});

	it('defaults new deploy settings to unrestricted', () => {
		expect(DEFAULT_SERVICE_CONFIG.deploy).toMatchObject({
			memoryMb: null,
			readOnlyRootFilesystem: false
		});
		expect(ServiceConfigPatch.safeParse({ deploy: { memoryMb: 8 } }).success).toBe(false);
	});

	it('turns blank optional config text into null', () => {
		expect(ServiceConfigPatch.parse({ deploy: { startCommand: '  ' } })).toEqual({
			deploy: { startCommand: null }
		});
		expect(ServiceConfigPatch.safeParse({ deploy: { replicas: 0 } }).success).toBe(false);
		expect(ServiceConfigPatch.safeParse({ networking: { port: 70000 } }).success).toBe(false);
	});

	it('validates variable keys and defaults set/unset', () => {
		expect(StageVariables.parse({ environmentId: 'env_1' })).toEqual({
			environmentId: 'env_1',
			set: {},
			unset: [],
			seal: [],
			restore: []
		});
		expect(StageVariables.safeParse({ environmentId: 'e', seal: ['bad key'] }).success).toBe(false);
		expect(StageVariables.safeParse({ environmentId: 'e', set: { '1BAD': 'x' } }).success).toBe(
			false
		);
		expect(StageVariables.safeParse({ environmentId: 'e', unset: ['OK_KEY'] }).success).toBe(true);
	});
});

describe('VolumeConfig', () => {
	const mount = (mountPath: string | null) => VolumeConfig.safeParse({ mountPath });

	it('takes an absolute data directory, or none', () => {
		expect(mount('/var/lib/postgresql/data').data).toEqual({
			mountPath: '/var/lib/postgresql/data'
		});
		expect(mount(' /data ').data).toEqual({ mountPath: '/data' });
		expect(mount(null).success).toBe(true);
	});

	it('refuses relative paths and system directories', () => {
		expect(mount('data').error?.issues[0]?.message).toBe('Use an absolute path, like /data');
		for (const path of ['/', '//', '/proc', '/sys/', '/dev']) {
			expect(mount(path).error?.issues[0]?.message).toBe(
				'Choose a directory for the data, like /data'
			);
		}
	});
});

describe('SaveBackupStorage', () => {
	const base = { endpoint: 'https://s3.example.com', bucket: 'my-backups', accessKeyId: 'AKID' };

	it('normalises the endpoint and folder and fills defaults', () => {
		expect(
			SaveBackupStorage.parse({
				...base,
				endpoint: ' https://s3.example.com/// ',
				prefix: '/tramline/prod/'
			})
		).toEqual({
			...base,
			region: 'us-east-1',
			prefix: 'tramline/prod',
			pathStyle: true
		});
	});

	it('refuses bad endpoints and bucket names', () => {
		const issue = (input: object) =>
			SaveBackupStorage.safeParse({ ...base, ...input }).error?.issues[0]?.message;
		expect(issue({ endpoint: 'ftp://s3.example.com' })).toBe(
			'Use the bucket service’s http(s) URL'
		);
		expect(issue({ bucket: 'Has_Upper' })).toBe('Not a valid bucket name');
		expect(issue({ accessKeyId: ' ' })).toBe('Access key ID is required');
	});
});

describe('Hostname', () => {
	it('normalises case, whitespace and a trailing dot', () => {
		expect(Hostname.parse(' Shop.Example.COM. ')).toBe('shop.example.com');
	});

	it('refuses IP addresses and malformed names', () => {
		expect(Hostname.safeParse('10.0.0.1').error?.issues[0]?.message).toBe(
			'Use a domain name, not an IP address'
		);
		expect(Hostname.safeParse('no-dot').error?.issues[0]?.message).toBe(
			'Enter a domain like app.example.com'
		);
	});
});

describe('private networks a service may reach', () => {
	it.each(['192.168.1.20', '10.0.5.0/24', ' 172.16.0.0/12 '])('accepts %s', (value) => {
		expect(PRIVATE_CIDR.parse(value)).toBe(value.trim());
	});
	it.each([
		'169.254.169.254',
		'169.254.0.0/16',
		'168.63.129.16',
		'0.0.0.0/0',
		'128.0.0.0/1',
		'169.0.0.0/8',
		'169.252.0.0/14',
		'168.63.129.0/24',
		'168.0.0.0/8',
		'127.0.0.1',
		'127.0.0.0/8',
		'0.0.0.0/8',
		'fd00:ec2::254',
		'10.0.0.0/33'
	])('refuses %s', (value) => {
		expect(PRIVATE_CIDR.safeParse(value).success).toBe(false);
		expect(ServiceConfigPatch.safeParse({ networking: { privateNetworks: [value] } }).success).toBe(
			false
		);
	});
});

describe('TCP allowlist addresses', () => {
	it.each(['999.1.2.3', '192.0.2.1/99', '2001:db8::/129', 'abc', '1:2:3', '192.0.2.1/-1', '::/'])(
		'rejects invalid address or prefix %s',
		(value) => {
			expect(CIDR.safeParse(value).success).toBe(false);
			expect(ServiceConfigPatch.safeParse({ networking: { tcpAllowlist: [value] } }).success).toBe(
				false
			);
		}
	);
	it.each(['192.0.2.1', '0.0.0.0/0', '192.0.2.1/32', '2001:db8::1', '::/0', '2001:db8::1/128'])(
		'accepts valid address or prefix %s',
		(value) => {
			expect(CIDR.parse(` ${value} `)).toBe(value);
		}
	);
});

describe('public access', () => {
	const TOKEN = 'cf-api-token-0123456789abcdef';
	const tunnel = (fields: Record<string, unknown>) =>
		CreatePublicTunnel.safeParse({
			apiToken: TOKEN,
			zoneId: 'zone_1',
			subdomain: 'tramline',
			originUrl: 'http://localhost:3000',
			nodeId: null,
			...fields
		});

	it('takes the token out of a pasted Bearer line, and rejects what isn’t one', () => {
		const parse = (apiToken: string) => ListCloudflareZones.safeParse({ apiToken });
		expect(parse(`-H "Authorization: Bearer ${TOKEN}"`).data?.apiToken).toBe(TOKEN);
		expect(parse(` cf-api-token-\n0123456789abcdef `).data?.apiToken).toBe(TOKEN);
		expect(parse('too-short').success).toBe(false);
		expect(parse('not a token at all, really!').success).toBe(false);
	});

	it('takes a subdomain, the zone itself, or rejects a malformed or long name', () => {
		expect(tunnel({ subdomain: ' Nodes.Home ' }).data?.subdomain).toBe('nodes.home');
		expect(tunnel({ subdomain: '' }).success).toBe(true);
		expect(tunnel({ subdomain: '-bad' }).success).toBe(false);
		expect(tunnel({ subdomain: 'a..b' }).success).toBe(false);
		expect(tunnel({ subdomain: 'a'.repeat(201) }).success).toBe(false);
	});

	it('takes an http(s) origin without its trailing slash', () => {
		expect(tunnel({ originUrl: ' http://10.0.0.5:3000/ ' }).data?.originUrl).toBe(
			'http://10.0.0.5:3000'
		);
		expect(tunnel({ originUrl: 'ftp://10.0.0.5' }).success).toBe(false);
		expect(UpdatePublicTunnel.parse({ originUrl: 'https://x.test/' })).toEqual({
			originUrl: 'https://x.test'
		});
	});
});

describe('config files', () => {
	const file = (path: string) => ServiceFile.safeParse({ path, content: 'x' }).success;

	it('go at an absolute path to a file, outside the kernel’s directories', () => {
		expect(file('/etc/kong/kong.yml')).toBe(true);
		expect(file('etc/kong.yml')).toBe(false);
		expect(file('/etc/kong/')).toBe(false);
		expect(file('/etc/../root/x')).toBe(false);
		expect(file('/proc/self/x')).toBe(false);
		expect(file('/dev/x')).toBe(false);
		expect(file('/sysadmin/notes')).toBe(true);
		expect(ServiceFile.safeParse({ path: '/a', content: 'x'.repeat(65_537) }).success).toBe(false);
	});

	it("can't share a path", () => {
		const files = [
			{ path: '/a', content: '1' },
			{ path: '/a', content: '2' }
		];
		expect(ServiceConfigPatch.safeParse({ deploy: { files } }).success).toBe(false);
		expect(ServiceConfigPatch.safeParse({ deploy: { files: files.slice(1) } }).success).toBe(true);
	});
});

describe('templates', () => {
	const digest = `@sha256:${'0'.repeat(64)}`;
	const base = {
		id: 'stack',
		version: 1,
		name: 'Stack',
		tagline: 'A stack',
		description: '',
		icon: 'box',
		services: [{ key: 'api', name: 'api', image: `acme/api:1${digest}` }]
	};

	it("can't open private networks, which is for an install admin", () => {
		const open = (privateNetworks: string[]) =>
			Template.safeParse({
				...base,
				services: [{ ...base.services[0], config: { networking: { privateNetworks } } }]
			});
		expect(open(['10.0.0.0/8']).error?.issues[0]).toMatchObject({
			message: "A template can't open private networks; an admin opens them after installing",
			path: ['services', 0, 'config', 'networking', 'privateNetworks']
		});
		expect(open([]).success).toBe(true);
	});

	it('fills in defaults, and generated values say how they are made', () => {
		const parsed = Template.parse({
			...base,
			services: [
				{
					...base.services[0],
					variables: {
						SECRET: { generate: 'secret' },
						HEX: { generate: 'secret', length: 64, encoding: 'hex' },
						TOKEN: { generate: 'jwt', secret: 'SECRET', claims: { role: 'anon' }, sealed: false },
						ADMIN_KEY: {
							generate: 'convex-admin-key',
							secret: 'HEX',
							instanceName: 'INSTANCE_NAME'
						}
					}
				}
			]
		});
		expect(parsed).toMatchObject({ questions: [], notes: [], tags: [] });
		expect(parsed.services[0]).toMatchObject({
			config: {},
			position: { x: 0, y: 0 },
			variables: {
				SECRET: {
					generate: 'secret',
					length: 40,
					encoding: 'alphanumeric',
					sealed: true,
					revealOnce: false
				},
				HEX: { generate: 'secret', length: 64, encoding: 'hex', sealed: true, revealOnce: false },
				TOKEN: { generate: 'jwt', years: 10, sealed: false, revealOnce: false },
				ADMIN_KEY: {
					generate: 'convex-admin-key',
					secret: 'HEX',
					instanceName: 'INSTANCE_NAME',
					sealed: true,
					revealOnce: true
				}
			}
		});
	});

	it('starts a service only after others of its own services', () => {
		const db = { key: 'db', name: 'db', image: `postgres:17${digest}` };
		const api = (dependsOn: string[]) => ({
			...base.services[0],
			config: { deploy: { dependsOn } }
		});
		expect(Template.safeParse({ ...base, services: [db, api(['db'])] }).success).toBe(true);
		expect(Template.safeParse({ ...base, services: [db, api(['cache'])] }).success).toBe(false);
		expect(Template.safeParse({ ...base, services: [db, api(['api'])] }).success).toBe(false);
	});

	it('needs images pinned by digest and keys that are names', () => {
		expect(
			Template.safeParse({ ...base, services: [{ ...base.services[0], image: 'acme/api:1' }] })
				.success
		).toBe(false);
		expect(Template.safeParse({ ...base, id: 'Not An Id' }).success).toBe(false);
		expect(Template.safeParse({ ...base, services: [] }).success).toBe(false);
		expect(Template.safeParse({ ...base, docsUrl: 'javascript:alert(1)' }).success).toBe(false);
		expect(Template.safeParse({ ...base, docsUrl: 'https://docs.example.com' }).success).toBe(true);
	});
});

describe('contract hardening', () => {
	it('validates single-segment entity IDs', () => {
		expect(EntityId.safeParse('prj_01JB8Z').success).toBe(true);
		expect(EntityId.safeParse('../tokens').success).toBe(false);
		expect(EntityId.safeParse('id?foo=bar').success).toBe(false);
		expect(EntityId.safeParse('id#frag').success).toBe(false);
	});

	it('restricts ServiceSource, dockerfilePath, and mountPath against traversal and flag injection', () => {
		const repo = (overrides: Record<string, unknown>) =>
			ServiceSource.safeParse({
				type: 'repo',
				repo: 'https://github.com/acme/api',
				branch: 'main',
				rootDirectory: '/',
				...overrides
			});
		expect(repo({}).success).toBe(true);
		expect(repo({ repo: 'file:///etc/passwd' }).success).toBe(false);
		expect(repo({ repo: 'ext::sh -c id' }).success).toBe(false);
		expect(repo({ branch: '--upload-pack=sh' }).success).toBe(false);
		expect(repo({ branch: 'a..b' }).success).toBe(false);
		expect(repo({ rootDirectory: '../../etc' }).success).toBe(false);
		expect(ServiceSource.safeParse({ type: 'image', image: '--flag' }).success).toBe(false);
		expect(
			ServiceConfigPatch.safeParse({ build: { dockerfilePath: '../../etc/passwd' } }).success
		).toBe(false);
		expect(ServiceConfigPatch.safeParse({ build: { dockerfilePath: '-f' } }).success).toBe(false);
		expect(VolumeConfig.safeParse({ mountPath: '/proc/self' }).success).toBe(false);
		expect(VolumeConfig.safeParse({ mountPath: '/dev/shm' }).success).toBe(false);
		expect(VolumeConfig.safeParse({ mountPath: '/data/../../etc' }).success).toBe(false);
		expect(ServiceFile.safeParse({ path: '/etc/a\nb', content: 'x' }).success).toBe(false);
	});

	it('enforces DeployConfig invariants and strict write schemas', () => {
		expect(
			ServiceConfigPatch.safeParse({ deploy: { memoryMb: 256, memoryRequestMb: 512 } }).success
		).toBe(false);
		expect(
			ServiceConfigPatch.safeParse({
				deploy: { readOnlyRootFilesystem: true, files: [{ path: '/a', content: 'x' }] }
			}).success
		).toBe(false);
		// an image's arguments, or a command in a shell: not both
		expect(
			ServiceConfigPatch.safeParse({ deploy: { args: ['start'], startCommand: 'node a.js' } })
				.success
		).toBe(false);
		expect(ServiceConfigPatch.safeParse({ deploy: { args: ['start', '--x'] } }).success).toBe(true);
		expect(ServiceConfigPatch.safeParse({ deploy: { args: [] } }).success).toBe(false);
		expect(ServiceConfigPatch.safeParse({ deploy: { healthcheckPath: 'health' } }).success).toBe(
			false
		);
		expect(ServiceConfigPatch.safeParse({ deploy: { healthcheckPath: '/health' } }).success).toBe(
			true
		);
		// strict schemas reject unknown fields instead of silently stripping them
		expect(ServiceConfigPatch.safeParse({ deploy: { readOnlyRootFs: true } }).success).toBe(false);
		expect(UpdateNode.safeParse({ unknownField: true }).success).toBe(false);
	});

	it('validates mesh endpoints, pools, tokens, OIDC, origins, and scan bounds', () => {
		expect(MESH_ENDPOINT.safeParse('203.0.113.7:51820').success).toBe(true);
		expect(MESH_ENDPOINT.safeParse('[2001:db8::1]:51820').success).toBe(true);
		expect(MESH_ENDPOINT.safeParse('203.0.113.7:0').success).toBe(false);
		expect(MESH_ENDPOINT.safeParse('203.0.113.7:65536').success).toBe(false);
		expect(MESH_ENDPOINT.safeParse('-flag.example:51820').success).toBe(false);

		expect(UpdateNodePool.safeParse({ minNodes: 5, maxNodes: 2 }).success).toBe(false);
		expect(UpdateNodePool.safeParse({ minNodes: 2, maxNodes: 5 }).success).toBe(true);
		const pool = { name: 'web', account: 'acct_1', region: 'eu-1', maxNodes: 2 };
		expect(CreateNodePool.safeParse({ ...pool, offer: 'small' }).success).toBe(true);
		expect(CreateNodePool.safeParse({ ...pool, offers: ['small', 'large'] }).success).toBe(true);
		// a size or sizes, not both or neither, and not too many
		expect(CreateNodePool.safeParse({ ...pool, offer: 'small', offers: ['large'] }).success).toBe(
			false
		);
		expect(CreateNodePool.safeParse(pool).success).toBe(false);
		expect(
			CreateNodePool.safeParse({ ...pool, offers: ['a', 'b', 'c', 'd', 'e', 'f'] }).success
		).toBe(false);
		expect(UpdateNodePool.safeParse({ offers: [] }).success).toBe(false);
		expect(
			CreateOidcTrust.safeParse({
				repository: '../evil',
				refPattern: null,
				environment: null,
				scopes: ['read']
			}).success
		).toBe(false);
		expect(
			CreateApiToken.safeParse({
				name: 'ci',
				scopes: ['read', 'write', 'deploy', 'admin', 'read'],
				expiresInDays: 30
			}).success
		).toBe(false);
		// admin tokens are short-lived, and never trusted to a workflow
		const admin = (expiresInDays: number | null) =>
			CreateApiToken.safeParse({ name: 'agent', scopes: ['admin'], expiresInDays }).success;
		expect([admin(30), admin(90), admin(91), admin(365), admin(null)]).toEqual([
			true,
			true,
			false,
			false,
			false
		]);
		expect(
			CreateApiToken.safeParse({ name: 'agent', scopes: ['deploy'], expiresInDays: null }).success
		).toBe(true);
		expect(
			CreateOidcTrust.safeParse({
				repository: 'acme/app',
				refPattern: null,
				environment: null,
				scopes: ['deploy', 'admin']
			}).success
		).toBe(false);
		expect(
			UpdatePublicTunnel.safeParse({ originUrl: 'http://user:pass@localhost:3000' }).success
		).toBe(false);
		expect(InstallTemplate.safeParse({ template: '../evil' }).success).toBe(false);

		const finding = {
			id: 'CVE-2026-0001',
			severity: 'high' as const,
			package: 'openssl',
			installed: '1.0',
			fixed: '1.1',
			title: null
		};
		expect(
			ScanResult.safeParse({
				scanner: 'Trivy',
				outcome: 'warned',
				counts: { critical: 0, high: 51, medium: 0, low: 0, unknown: 0 },
				fixableCritical: 0,
				findings: Array.from({ length: MAX_SCAN_FINDINGS + 1 }, () => finding),
				error: null,
				scannedAt: new Date().toISOString()
			}).success
		).toBe(false);
	});
});

describe('public ports', () => {
	const parse = (publicPorts: unknown[]) =>
		ServiceConfigPatch.safeParse({ networking: { publicPorts } });
	const open = (port: number, allow = ['0.0.0.0/0']) => ({ port, target: port, allow });

	it("aren't ones the machine or Tramline uses", () => {
		for (const [port, what] of [
			[22, 'SSH'],
			[443, 'public domains'],
			[30_500, 'Postgres TCP proxies']
		] as const) {
			expect(reservedPort(port)).toBe(what);
			expect(parse([open(port)]).error?.issues[0]?.message).toBe(
				`Port ${port} is kept for ${what}`
			);
		}
		expect(reservedPort(25)).toBeNull();
		expect(parse([open(25), open(993)]).success).toBe(true);
		expect(parse([open(25), open(25)]).success).toBe(false);
	});

	it('say who may connect, by IPv4 address', () => {
		for (const allow of [[], ['::/0'], ['mail.example.com']]) {
			expect(parse([open(993, allow)]).success).toBe(false);
		}
		expect(isLimited({ allow: ['203.0.113.7', '198.51.100.0/24'] })).toBe(true);
		expect(isLimited({ allow: ['203.0.113.7', '0.0.0.0/0'] })).toBe(false);
	});

	it('can come with a template, unlike private networks', () => {
		const service = (networking: object) =>
			TemplateService.safeParse({
				key: 'mail',
				name: 'mail',
				image: `mail@sha256:${'a'.repeat(64)}`,
				config: { networking }
			});
		expect(service({ port: 80 }).success).toBe(true);
		// only Tramline's own: saving one that does is refused by the control plane
		expect(service({ publicPorts: [open(25)] }).success).toBe(true);
		expect(service({ privateNetworks: ['10.0.0.0/8'] }).error?.issues[0]?.message).toContain(
			"can't open private networks"
		);
	});

	it('lead a domain to the service’s port, unless that’s only for other services', () => {
		const port = (networking: object) =>
			webPort(mergeConfig(DEFAULT_SERVICE_CONFIG, { networking }));
		expect(port({ port: 8080 })).toBe(8080);
		expect(port({ port: 2526, privatePort: true })).toBeNull();
		expect(port({})).toBeNull();
	});

	it('can come with a part of a template for when they open on another machine', () => {
		const service = (key: string, rest: object = {}) => ({
			key,
			name: key,
			image: `mail@sha256:${'a'.repeat(64)}`,
			...rest
		});
		const issues = (...services: object[]) =>
			Template.safeParse({
				id: 'mail',
				version: 1,
				name: 'Mail',
				tagline: 'Mail',
				description: '',
				icon: 'mail',
				services
			}).error?.issues.map((i) => i.message) ?? [];
		const opens = { config: { networking: { publicPorts: [open(25)] } } };
		const forwarded = { networking: { port: 2526, privatePort: true } };
		const front = service('send', { front: true });

		expect(issues(service('mail', { ...opens, forwarded }), front)).toEqual([]);
		expect(issues(service('mail', { forwarded }))).toEqual([
			'mail says what changes when its ports are forwarded, but opens none'
		]);
		// there's no machine in front without ports to pass on, and it opens none of its own
		expect(issues(service('mail'), front)).toHaveLength(1);
		expect(issues(service('mail', opens), { ...front, ...opens })).toHaveLength(1);
		// that part can't reach further than the ports
		expect(
			issues(
				service('mail', {
					...opens,
					forwarded: { networking: { privateNetworks: ['10.0.0.0/8'] } }
				})
			)
		).toHaveLength(1);
	});
});
