import type { Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { connect } from 'node:tls';
import {
	ALL_NODES_ONLINE,
	becomeInstallAdmin,
	createProject,
	currentEnvironment,
	expect,
	test
} from './helpers';

const serviceNode = (page: Page, name: string) =>
	page.getByTestId('service-node').filter({ hasText: name });

async function addWhoami(page: Page, patch: object) {
	const projectId = new URL(page.url()).pathname.split('/').at(-1)!;
	const environmentId = await currentEnvironment(page);
	const created = await page.request.post('/api/v1/services', {
		data: { projectId, kind: 'image', source: { type: 'image', image: 'traefik/whoami' } }
	});
	expect(created.ok(), await created.text()).toBe(true);
	const { id } = (await created.json()) as { id: string };
	const url = `/api/v1/services/${id}/config?environmentId=${environmentId}`;
	const staged = await page.request.patch(url, { data: patch });
	expect(staged.ok(), await staged.text()).toBe(true);
	return { environmentId, url };
}

test('an install admin opens a port from the settings', async ({ page }) => {
	await becomeInstallAdmin(page);
	await page.goto('/');
	await createProject(page, 'Mail');
	const { url } = await addWhoami(page, {});
	await serviceNode(page, 'whoami').click();
	await page.getByRole('tab', { name: 'Settings' }).click();

	const ports = page.getByTestId('public-ports');
	await ports.getByRole('button', { name: 'Add port' }).click();
	await ports.getByLabel('Port', { exact: true }).fill('443');
	await ports.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(ports.getByRole('alert')).toContainText('kept for public domains');
	await ports.getByLabel('Port', { exact: true }).fill('993');
	await ports.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(ports.getByTestId('public-port')).toContainText('Anyone can connect');
	await expect(ports.getByLabel('Machine')).toContainText('Choose a machine');
	await expect
		.poll(async () => (await (await page.request.get(url)).json()).effective.networking.publicPorts)
		.toEqual([{ port: 993, target: 993, allow: ['0.0.0.0/0'] }]);
	if (process.env.SHOTS) await ports.screenshot({ path: `${process.env.SHOTS}/public-ports.png` });
	await ports.getByRole('button', { name: 'Close port 993' }).click();
	await expect(ports.getByTestId('public-port')).toHaveCount(0);
});

test.describe('on a real machine', () => {
	test.skip(process.env.TRAMLINE_E2E_DOCKER !== '1', 'needs Docker: set TRAMLINE_E2E_DOCKER=1');
	test.setTimeout(600_000);

	// A client that isn't on this machine, as far as its network is concerned: Docker treats
	// connections from the host itself, or from its own networks, differently from outside ones.
	const HOST = '198.51.100.1';
	const CLIENT = '198.51.100.2';
	const sudo = (...args: string[]) => execFileSync('sudo', ['-n', ...args], { encoding: 'utf8' });

	test.beforeAll(() => {
		sudo('ip', 'netns', 'add', 'tl-client');
		sudo('ip', 'link', 'add', 'tl-out', 'type', 'veth', 'peer', 'name', 'tl-in');
		sudo('ip', 'link', 'set', 'tl-in', 'netns', 'tl-client');
		sudo('ip', 'addr', 'add', `${HOST}/24`, 'dev', 'tl-out');
		sudo('ip', 'link', 'set', 'tl-out', 'up');
		sudo('ip', '-n', 'tl-client', 'addr', 'add', `${CLIENT}/24`, 'dev', 'tl-in');
		sudo('ip', '-n', 'tl-client', 'link', 'set', 'tl-in', 'up');
	});
	test.afterAll(() => {
		// its end of the pair goes with it
		sudo('ip', 'netns', 'del', 'tl-client');
	});

	/** What whoami answers the outside client on this port, or '' when nothing does. */
	const fromOutside = (port: number) => {
		try {
			return sudo(
				...['ip', 'netns', 'exec', 'tl-client'],
				...['curl', '-s', '-m', '4', `http://${HOST}:${port}/`]
			);
		} catch {
			return '';
		}
	};

	/** What a command says, or how it failed. */
	const say = (...args: string[]) => {
		try {
			return `$ ${args.join(' ')}\n${sudo(...args)}`;
		} catch (error) {
			const { stderr, stdout } = error as { stderr?: string; stdout?: string };
			return `$ ${args.join(' ')}\n${stdout ?? ''}${stderr ?? String(error)}`;
		}
	};

	// how far a connection got: only the machine's own rules and counters can say
	test.afterEach(async ({ page }, testInfo) => {
		if (testInfo.status !== testInfo.expectedStatus && testInfo.status !== 'skipped') {
			const report = [
				say('ip', 'netns', 'exec', 'tl-client', 'curl', '-sv', '-m', '4', `http://${HOST}:5080/`),
				say('curl', '-sv', '-m', '4', `http://${HOST}:5080/`),
				say('docker', 'ps', '--format', '{{.Names}} {{.Ports}}'),
				say('docker', 'version', '--format', '{{.Server.Version}}'),
				say('ip', 'addr'),
				say('ip', 'route'),
				say('ip', '-n', 'tl-client', 'addr'),
				say('iptables', '-t', 'raw', '-S', '-v'),
				say('iptables', '-t', 'nat', '-S', '-v'),
				say('iptables', '-S', '-v'),
				say('nft', 'list', 'tables'),
				say('sysctl', 'net.ipv4.ip_forward', 'net.ipv4.conf.tl-out.forwarding'),
				say('sysctl', 'net.ipv4.conf.all.rp_filter', 'net.ipv4.conf.tl-out.rp_filter')
			].join('\n\n');
			await testInfo.attach('network', { body: report, contentType: 'text/plain' });
			console.log(report);
		}
		// lets go of the ports, for a retry
		const projectId = new URL(page.url()).pathname.split('/').at(-1)!;
		await page.request.delete(`/api/v1/projects/${projectId}`);
	});

	test("a service that does its own TLS is given its domain's certificate", async ({ page }) => {
		await becomeInstallAdmin(page);
		await page.goto('/');
		await createProject(page, 'Certificate');
		await expect(page.getByTestId('node-status')).toHaveText(ALL_NODES_ONLINE, {
			timeout: 30_000
		});
		const nodes = (await (await page.request.get('/api/v1/nodes')).json()) as {
			id: string;
			name: string;
		}[];
		const local = nodes.find((n) => n.name === 'local')!.id;
		const projectId = new URL(page.url()).pathname.split('/').at(-1)!;
		const environmentId = await currentEnvironment(page);
		const created = await page.request.post('/api/v1/services', {
			data: { projectId, kind: 'image', source: { type: 'image', image: 'nginx:1.27' } }
		});
		const { id } = (await created.json()) as { id: string };
		const dir = '/etc/tramline/certificate';
		const staged = await page.request.patch(
			`/api/v1/services/${id}/config?environmentId=${environmentId}`,
			{
				data: {
					build: { scan: 'off' },
					deploy: {
						node: local,
						startCommand: `until [ -s ${dir}/tls.key ]; do sleep 1; done; exec nginx -g 'daemon off;'`,
						files: [
							{
								path: '/etc/nginx/conf.d/default.conf',
								content: `server { listen 5443 ssl; ssl_certificate ${dir}/tls.crt; ssl_certificate_key ${dir}/tls.key; return 200; }`
							}
						]
					},
					networking: { publicPorts: [{ port: 5443, target: 5443, allow: ['0.0.0.0/0'] }] }
				}
			}
		);
		expect(staged.ok(), await staged.text()).toBe(true);

		// a .localhost name needs no proof, and its certificate comes from the ingress's own authority
		await serviceNode(page, 'nginx').click();
		await page.getByRole('tab', { name: 'Settings' }).click();
		const domains = page.getByTestId('custom-domains');
		await domains.getByLabel('Custom domain').fill('mail-cert.localhost');
		await domains.getByRole('button', { name: 'Add', exact: true }).click();
		await domains.getByLabel('Give the service its certificate').click();
		await expect(domains.getByLabel('Give the service its certificate')).toBeChecked();
		const deployed = await page.request.post(`/api/v1/environments/${environmentId}/deploy`, {
			data: {}
		});
		expect(deployed.ok(), await deployed.text()).toBe(true);

		/** The names on the certificate it serves, once that's one from the ingress's authority. */
		const names = async () => {
			let ca: string;
			try {
				const root = '/data/caddy/pki/authorities/local/root.crt';
				ca = sudo('docker', 'exec', `tramline-ingress-${local}`, 'cat', root);
			} catch {
				return '';
			}
			return new Promise<string>((resolve) => {
				const socket = connect(
					{ host: '127.0.0.1', port: 5443, servername: 'mail-cert.localhost', ca },
					() => {
						resolve(socket.getPeerCertificate().subjectaltname ?? '');
						socket.destroy();
					}
				);
				socket.on('error', () => resolve(''));
				socket.setTimeout(4_000, () => socket.destroy(new Error('timeout')));
			});
		};
		await expect.poll(names, { timeout: 300_000 }).toBe('DNS:mail-cert.localhost');
		// only the user the container runs as can read the key
		const [running] = sudo(
			'docker',
			'ps',
			'--format',
			'{{.Names}}',
			'--filter',
			'ancestor=nginx:1.27'
		)
			.trim()
			.split('\n');
		expect(sudo('docker', 'exec', running!, 'stat', '-c', '%a %u', `${dir}/tls.key`).trim()).toBe(
			'600 0'
		);
		await expect(domains.getByTestId('domain-certificate')).toContainText('It has a certificate', {
			timeout: 30_000
		});
	});

	test("the service sees who connects, and a limited port lets in only who's listed", async ({
		page
	}) => {
		await becomeInstallAdmin(page);
		await page.goto('/');
		await createProject(page, 'Ports');
		await expect(page.getByTestId('node-status')).toHaveText(ALL_NODES_ONLINE, {
			timeout: 30_000
		});
		const nodes = (await (await page.request.get('/api/v1/nodes')).json()) as {
			id: string;
			name: string;
		}[];
		const local = nodes.find((n) => n.name === 'local')!.id;
		const open = (port: number, address: string) => ({ port, target: 80, allow: [address] });
		const { environmentId, url } = await addWhoami(page, {
			build: { scan: 'off' },
			deploy: { node: local },
			networking: {
				publicPorts: [
					open(5080, '0.0.0.0/0'),
					open(5081, `${CLIENT}/32`),
					open(5082, '203.0.113.7')
				]
			}
		});
		const deploy = async () => {
			const deployed = await page.request.post(`/api/v1/environments/${environmentId}/deploy`, {
				data: {}
			});
			expect(deployed.ok(), await deployed.text()).toBe(true);
		};
		await deploy();
		await expect(serviceNode(page, 'whoami')).toContainText('Online', { timeout: 300_000 });

		// connections arrive with the client's own address
		await expect
			.poll(() => fromOutside(5080), { timeout: 30_000 })
			.toContain(`RemoteAddr: ${CLIENT}:`);
		expect(fromOutside(5081)).toContain(`RemoteAddr: ${CLIENT}:`);
		expect(fromOutside(5082)).toBe('');

		// a deploy hands the ports to the new version, with the new limits
		const before = /Hostname: (\S+)/.exec(fromOutside(5080))![1];
		const staged = await page.request.patch(url, {
			data: {
				networking: { publicPorts: [open(5080, '203.0.113.7'), open(5082, CLIENT)] }
			}
		});
		expect(staged.ok(), await staged.text()).toBe(true);
		await deploy();
		await expect
			.poll(() => /Hostname: (\S+)/.exec(fromOutside(5082))?.[1] ?? before, { timeout: 180_000 })
			.not.toBe(before);
		expect(fromOutside(5080)).toBe('');
		expect(fromOutside(5081)).toBe('');
	});
});
