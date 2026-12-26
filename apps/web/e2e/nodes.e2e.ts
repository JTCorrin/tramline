import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { E2E_AGENT_IMAGE, E2E_NODE, INGRESS_PORT } from '../playwright.config';
import {
	becomeInstallAdmin,
	createProject,
	currentEnvironment,
	execIn,
	expect,
	openNodesAddMenu,
	test,
	viaIngress
} from './helpers';
import { addOutsideClient, CLIENT, fromOutside, removeOutsideClient } from './outside';

test.skip(process.env.TRAMLINE_E2E_DOCKER !== '1', 'needs Docker: set TRAMLINE_E2E_DOCKER=1');
// a fresh Docker daemon pulls Caddy and the workload's image, and a volume moves there and back
test.setTimeout(900_000);

const dockerHost = `tcp://127.0.0.1:${E2E_NODE.dockerPort}`;
const inNode = (...args: string[]) =>
	execFileSync('docker', ['-H', dockerHost, ...args], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore']
	}).trim();

// it claims the install and creates a second Docker daemon, so a retry can't start over
test.describe.configure({ retries: 0 });

let agent: ChildProcess | undefined;
let agentLog = '';

/** What each node's mesh saw, attached when the test fails. */
// Playwright requires the fixtures argument to be destructured, even when none are used
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
	if (testInfo.status === testInfo.expectedStatus) return;
	const run = (cmd: string) => {
		try {
			return execFileSync('sh', ['-c', `${cmd} 2>&1`], { encoding: 'utf8' });
		} catch (error) {
			return String((error as { stdout?: string }).stdout ?? error);
		}
	};
	const local = '$(docker ps -q --filter name=tramline-mesh- | head -1)';
	const remote = `docker -H ${dockerHost}`;
	const remoteMesh = `$(${remote} ps -q --filter name=tramline-mesh- | head -1)`;
	const report = [
		'== local mesh logs',
		run(`docker logs ${local}`),
		'== local wg show',
		run(`docker exec ${local} wg show`),
		'== local mesh config (without its key)',
		run(`docker exec ${local} grep -v privateKey /etc/tramline/mesh.json`),
		'== second node: containers',
		run(`${remote} ps -a --format '{{.Names}} {{.Status}}'`),
		'== second node: mesh logs',
		run(`${remote} logs ${remoteMesh}`),
		'== second node: wg show',
		run(`${remote} exec ${remoteMesh} wg show`),
		'== local mesh: addresses, routes, listeners',
		run(`docker exec ${local} sh -c "ip -br addr; ip route; ss -ltn"`),
		'== local mesh: connecting to each remote forward',
		run(
			`docker exec ${local} node -e "const net=require('net');const c=JSON.parse(require('fs').readFileSync('/etc/tramline/mesh.json','utf8'));for(const f of c.forwards.filter(f=>f.to==='remote')){const s=net.connect(f.port,f.address);s.setTimeout(3000);s.on('connect',()=>{console.log(f.address+':'+f.port,'connected');s.destroy()});s.on('timeout',()=>{console.log(f.address+':'+f.port,'timed out');s.destroy()});s.on('error',e=>console.log(f.address+':'+f.port,e.message))}"`
		),
		'== second node mesh: addresses, routes, listeners',
		run(`${remote} exec ${remoteMesh} sh -c "ip -br addr; ip route; ss -ltn"`),
		'== second node: agent',
		agentLog
	].join('\n');
	await testInfo.attach('mesh-diagnostics', { body: report, contentType: 'text/plain' });
	console.log(report);
});

test.afterAll(() => {
	if (agent?.pid) {
		try {
			process.kill(-agent.pid, 'SIGTERM');
		} catch {
			// already gone
		}
	}
	execFileSync('docker', ['rm', '-f', '-v', E2E_NODE.container], { stdio: 'ignore' });
});

test('enroll a second node, reach it over the mesh, then move off it and remove it', async ({
	page,
	request
}) => {
	// the second machine: its own Docker daemon, reachable only from this one
	execFileSync('docker', ['rm', '-f', '-v', E2E_NODE.container], { stdio: 'ignore' });
	execFileSync('docker', [
		'run',
		'-d',
		'--privileged',
		'--name',
		E2E_NODE.container,
		'-e',
		'DOCKER_TLS_CERTDIR=',
		'-p',
		`127.0.0.1:${E2E_NODE.dockerPort}:2375`,
		'-p',
		`127.0.0.1:${E2E_NODE.ingressPort}:${INGRESS_PORT}`,
		'docker:27-dind'
	]);
	await expect
		.poll(
			() => {
				try {
					return inNode('version', '--format', '{{.Server.Version}}');
				} catch {
					return '';
				}
			},
			{ timeout: 60_000 }
		)
		.not.toBe('');

	// it runs its mesh container from this checkout's agent image
	execFileSync('sh', ['-c', `docker save ${E2E_AGENT_IMAGE} | docker -H ${dockerHost} load -q`], {
		stdio: 'ignore'
	});

	// an install admin creates a join command, starting the node cordoned
	await becomeInstallAdmin(page);
	await openNodesAddMenu(page);
	await page.getByRole('option', { name: /Manual machine/ }).click();
	const add = page.getByTestId('provision-machine-dialog');
	await add.getByLabel('Name').fill('dind');
	await add.getByRole('switch', { name: 'Start cordoned' }).click();
	await add.getByRole('button', { name: 'Create join command' }).click();
	const command = await page.getByTestId('join-command').inputValue();
	expect(command).toContain('/install.sh | sudo sh -s -- --url http://localhost:4173 --token ');
	const token = command.split('--token ')[1]!;
	await add.getByRole('button', { name: 'Done' }).click();

	// the agent joins with it (on this machine, driving the second daemon)
	agent = spawn('pnpm', ['--filter', '@tramline/agent', 'start'], {
		cwd: path.resolve(import.meta.dirname, '..'),
		detached: true,
		env: {
			...process.env,
			TRAMLINE_URL: 'http://localhost:4173',
			TRAMLINE_JOIN_TOKEN: token,
			DOCKER_HOST: dockerHost,
			TRAMLINE_AGENT_STATE_DIR: mkdtempSync(path.join(tmpdir(), 'tramline-e2e-node2-')),
			TRAMLINE_AGENT_HEALTH_PORT: String(E2E_NODE.healthPort),
			TRAMLINE_MESH_IMAGE: E2E_AGENT_IMAGE
		}
	});
	agent.stdout?.on('data', (chunk) => (agentLog += chunk));
	agent.stderr?.on('data', (chunk) => (agentLog += chunk));

	const machine = page.locator('[data-testid="machine-node"][data-node="dind"]');
	const inspector = page.getByTestId('node-inspector');
	await expect(machine).toContainText('online', { timeout: 60_000 });
	await expect(machine).toContainText('Cordoned');
	expect(agentLog).toContain('joined as node dind');

	// a service pinned to the cordoned node still runs there
	await page.goto('/');
	await createProject(page, 'Two nodes');
	await expect(page.getByTestId('node-status')).toContainText('2/2 nodes online');
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByRole('option', { name: 'Docker Image' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Image').fill('traefik/whoami');
	await dialog.getByRole('button', { name: 'Add service' }).click();

	const panel = page.getByTestId('service-panel');
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await page.getByLabel('Port').fill('80');
	await page.getByLabel('Port').press('Enter');
	await page.getByRole('switch', { name: 'Public domain' }).click();
	await page.getByLabel('Vulnerability scan').click();
	await page.getByRole('option', { name: 'Off' }).click();
	await page.getByLabel('Run on').click();
	await page.getByRole('option', { name: 'dind (cordoned)' }).click();
	await page.getByTestId('changes-bar').getByRole('button', { name: 'Deploy' }).click();

	const node = page.getByTestId('service-node').filter({ hasText: 'whoami' });
	await expect(node).toContainText('Online', { timeout: 300_000 });
	const url = new URL(await page.getByTestId('service-url').innerText());
	// served by the second node's own ingress, from a container in its daemon
	const onNode2 = () => viaIngress(request, E2E_NODE.ingressPort, url.hostname);
	await expect.poll(async () => (await onNode2()).status, { timeout: 30_000 }).toBe(200);
	expect(
		inNode('ps', '--filter', 'label=tramline.role=workload', '--format', '{{.Image}}')
	).toContain('whoami');

	// neither node has a public address yet, so the mesh can't connect them
	await page.goto('/nodes');
	await machine.click();
	await expect(inspector.getByTestId('node-mesh')).toContainText('behind NAT');
	await expect(inspector).toContainText("Can't reach local");

	// give the second node an address the first can reach: here, on the first node's mesh network
	const nodes = (await (await page.request.get('/api/v1/nodes')).json()) as {
		id: string;
		name: string;
	}[];
	const local = nodes.find((n) => n.name === 'local')!;
	await expect
		.poll(
			() => {
				try {
					execFileSync('docker', ['network', 'inspect', `tl-mesh-${local.id}`], {
						stdio: 'ignore'
					});
					return true;
				} catch {
					return false;
				}
			},
			{ timeout: 60_000 }
		)
		.toBe(true);
	execFileSync('docker', ['network', 'connect', `tl-mesh-${local.id}`, E2E_NODE.container]);
	const ip = execFileSync(
		'docker',
		[
			'inspect',
			'-f',
			`{{(index .NetworkSettings.Networks "tl-mesh-${local.id}").IPAddress}}`,
			E2E_NODE.container
		],
		{ encoding: 'utf8' }
	).trim();
	await inspector.getByRole('tab', { name: 'Settings' }).click();
	await inspector.getByLabel('Mesh endpoint').fill(`${ip}:51820`);
	await inspector.getByRole('button', { name: 'Save', exact: true }).click();
	await inspector.getByRole('tab', { name: 'Overview' }).click();
	await expect(inspector.getByTestId('node-mesh')).toContainText(`reachable at ${ip}:51820`);
	await expect(inspector).not.toContainText("Can't reach");

	// the local node is an edge, so it serves the service's domain too, over the mesh
	const onLocal = () => viaIngress(request, INGRESS_PORT, url.hostname);
	await expect.poll(async () => (await onLocal()).status, { timeout: 120_000 }).toBe(200);
	expect((await onLocal()).text).toContain('Hostname:');

	// and a service on the local node reaches it by its private name
	await page.goBack();
	// History navigation can finish before the project has hydrated. Opening
	// via Add is idempotent, so retry until its handler opens the palette.
	await expect(async () => {
		await page.getByRole('button', { name: /^Add/ }).click({ timeout: 1_000 });
		await expect(page.getByRole('option', { name: 'Docker Image' })).toBeVisible({
			timeout: 1_000
		});
	}).toPass({ timeout: 15_000 });
	await page.getByRole('option', { name: 'Docker Image' }).click();
	await dialog.getByLabel('Image').fill('busybox:1.37');
	await dialog.getByRole('button', { name: 'Add service' }).click();
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await page.getByLabel('Vulnerability scan').click();
	await page.getByRole('option', { name: 'Off' }).click();
	await page
		.getByLabel('Start command')
		.fill(
			'until wget -qO- http://whoami.production.tramline.internal/; do sleep 2; done; sleep 3600'
		);
	await page.getByLabel('Start command').press('Enter');
	await page.getByLabel('Run on').click();
	await page.getByRole('option', { name: 'local', exact: true }).click();
	await page.getByTestId('changes-bar').getByRole('button', { name: 'Deploy' }).click();
	await panel.getByRole('tab', { name: 'Deployments' }).click();
	await expect(page.getByTestId('deployment-logs')).toContainText('Hostname:', {
		timeout: 180_000
	});

	// draining keeps a pinned service where it is
	await page.goto('/nodes');
	await machine.click();
	await expect(inspector).toContainText('1 deployment');
	await inspector.getByRole('button', { name: 'Drain' }).click();
	await page.getByTestId('move-services-dialog').getByRole('button', { name: 'Drain' }).click();
	await expect(page.getByText('Staying: whoami')).toBeVisible();
	await expect(inspector).toContainText('Draining');

	// unpinned, it can't go back to a cordoned node, so it moves to the local one
	await page.goBack();
	await page.getByTestId('service-node').filter({ hasText: 'whoami' }).click();
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await page.getByLabel('Run on').click();
	await page.getByRole('option', { name: 'Any node' }).click();
	await page.getByTestId('changes-bar').getByRole('button', { name: 'Deploy' }).click();
	// served from the local node's own container now, and no longer by the second node
	await expect.poll(async () => (await onNode2()).status, { timeout: 300_000 }).toBe(404);
	await expect.poll(async () => (await onLocal()).status, { timeout: 30_000 }).toBe(200);

	// back in service, the second node takes one of two replicas: a registry image spreads
	const second = nodes.find((n) => n.name === 'dind')!;
	expect(
		(await page.request.patch(`/api/v1/nodes/${second.id}`, { data: { cordoned: false } })).ok()
	).toBe(true);
	await page.getByTestId('service-node').filter({ hasText: 'whoami' }).click();
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await page.getByLabel('Replicas').fill('2');
	await page.getByLabel('Replicas').press('Enter');
	await page.getByTestId('changes-bar').getByRole('button', { name: 'Deploy' }).click();
	// other tests run whoami too, so count only this service's containers
	const projectId = new URL(page.url()).pathname.split('/')[2];
	const listed = (await (
		await page.request.get(`/api/v1/services?projectId=${projectId}`)
	).json()) as { id: string; name: string }[];
	const whoami = listed.find((s) => s.name === 'whoami')!;
	const environments = (await (
		await page.request.get(`/api/v1/environments?projectId=${projectId}`)
	).json()) as { id: string }[];
	const workloads = async (on: (...args: string[]) => string) => {
		const deployments = (await (
			await page.request.get(
				`/api/v1/deployments?serviceId=${whoami.id}&environmentId=${environments[0]!.id}`
			)
		).json()) as { id: string }[];
		const ids = new Set(deployments.map((d) => d.id));
		return on(
			'ps',
			'--filter',
			'label=tramline.role=workload',
			'--format',
			'{{.Label "tramline.deployment"}}'
		)
			.split('\n')
			.filter((id) => ids.has(id)).length;
	};
	const onHere = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' });
	await expect.poll(() => workloads(inNode), { timeout: 300_000 }).toBe(1);
	await expect.poll(() => workloads(onHere), { timeout: 60_000 }).toBe(1);
	// each node's ingress serves its own replica
	await expect.poll(async () => (await onNode2()).status, { timeout: 60_000 }).toBe(200);
	await expect.poll(async () => (await onLocal()).status, { timeout: 30_000 }).toBe(200);

	// a service on the second node opens its ports on this one, which passes on who connects
	addOutsideClient();
	try {
		const api = async <T>(method: 'post' | 'patch' | 'delete', url: string, data: object = {}) => {
			const response = await page.request[method](`/api/v1/${url}`, { data });
			expect(response.ok(), await response.text()).toBe(true);
			return (method === 'delete' ? null : await response.json()) as T;
		};
		const project = await api<{ id: string }>('post', 'projects', { name: 'Forwarded' });
		const [env] = (await (
			await page.request.get(`/api/v1/environments?projectId=${project.id}`)
		).json()) as { id: string }[];
		const behind = await api<{ id: string }>('post', 'services', {
			projectId: project.id,
			kind: 'image',
			source: { type: 'image', image: 'nginx:1.27' }
		});
		await api('patch', `services/${behind.id}/config?environmentId=${env!.id}`, {
			build: { scan: 'off' },
			deploy: {
				node: second.id,
				files: [
					{
						path: '/etc/nginx/conf.d/default.conf',
						content:
							'server { listen 8081 proxy_protocol; location / { return 200 "client $proxy_protocol_addr"; } }'
					}
				]
			},
			networking: {
				publicPortsNode: local.id,
				publicPorts: [
					{ port: 5090, target: 8081, allow: ['0.0.0.0/0'], proxyProtocol: true },
					{ port: 5091, target: 8081, allow: ['203.0.113.7'], proxyProtocol: true }
				]
			}
		});
		await api('post', `environments/${env!.id}/deploy`);
		await expect.poll(() => fromOutside(5090), { timeout: 300_000 }).toBe(`client ${CLIENT}`);
		expect(fromOutside(5091)).toBe('');
		// the ports close here once the service is gone
		await api('delete', `projects/${project.id}`);
		await expect
			.poll(() => onHere('ps', '-q', '--filter', 'label=tramline.role=port-forward').trim(), {
				timeout: 60_000
			})
			.toBe('');
	} finally {
		removeOutsideClient();
	}

	// a service with data moves to the second node, its volume copied over the mesh
	// (the service panel is open, with an Add of its own for custom domains)
	await expect(async () => {
		await page.keyboard.press('ControlOrMeta+k');
		await expect(page.getByRole('option', { name: 'Docker Image' })).toBeVisible({
			timeout: 1_000
		});
	}).toPass({ timeout: 15_000 });
	await page.getByRole('option', { name: 'Docker Image' }).click();
	await dialog.getByLabel('Image').fill('alpine:3.22');
	await dialog.getByRole('button', { name: 'Add service' }).click();
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await page.getByLabel('Vulnerability scan').click();
	await page.getByRole('option', { name: 'Off' }).click();
	// a note only its first start writes: an empty volume after a move would get a new one
	await page
		.getByLabel('Start command')
		.fill('[ -f /data/note ] || date +%s%N > /data/note; sleep 3600');
	await page.getByLabel('Start command').press('Enter');
	await page.getByLabel('Mount path').fill('/data');
	await page.getByLabel('Mount path').press('Enter');
	await page.getByLabel('Run on').click();
	await page.getByRole('option', { name: 'local', exact: true }).click();
	await page.getByTestId('changes-bar').getByRole('button', { name: 'Deploy' }).click();
	const env = await currentEnvironment(page);
	const noteHere = () => {
		try {
			return execIn(env, 'alpine:3.22', 'cat /data/note');
		} catch {
			return '';
		}
	};
	await expect.poll(noteHere, { timeout: 300_000 }).toMatch(/^\d+$/);
	const note = noteHere();
	const noteOnNode2 = () => {
		try {
			const [name] = inNode(
				'ps',
				'--filter',
				'label=tramline.role=workload',
				// the only service with data there; it pulled alpine by digest, so no alpine:3.22
				'--filter',
				'label=tramline.stateful=true',
				'--format',
				'{{.Names}}'
			).split('\n');
			return name ? inNode('exec', name, 'cat', '/data/note') : '';
		} catch {
			return '';
		}
	};

	await page.goto('/nodes');
	// the local node is the control plane's on the canvas
	await page.getByTestId('control-plane-node').click();
	await inspector.getByRole('button', { name: 'Move services' }).click();
	const move = page.getByTestId('move-services-dialog');
	await move.getByLabel('Move to').click();
	await page.getByRole('option', { name: 'dind', exact: true }).click();
	const one = move.getByRole('checkbox', { name: /^Move alpine / });
	await expect(one).toBeEnabled({ timeout: 30_000 });
	// only this one: other tests' services run on the local node too
	const all = move.getByRole('checkbox', { name: 'Select all' });
	await all.check();
	await all.uncheck();
	await one.check();
	await move.getByRole('button', { name: 'Move 1 service' }).click();
	await expect(inspector.getByTestId('node-moves')).toContainText('Moved', { timeout: 300_000 });
	await expect.poll(noteOnNode2, { timeout: 60_000 }).toBe(note);

	// draining can move it back: whoami goes on its own, the data with it
	await page.goto('/nodes');
	await machine.click();
	await expect(inspector).toContainText('2 deployments');
	await inspector.getByRole('button', { name: 'Drain' }).click();
	const drain = page.getByTestId('move-services-dialog');
	await drain.getByRole('switch', { name: 'Also move services with data' }).click();
	await drain.getByRole('button', { name: 'Drain' }).click();
	await expect(inspector).toContainText('Draining');
	await expect.poll(() => workloads(inNode), { timeout: 300_000 }).toBe(0);
	await expect.poll(async () => (await onLocal()).status, { timeout: 30_000 }).toBe(200);
	await expect.poll(noteHere, { timeout: 300_000 }).toBe(note);

	// an empty node can be removed, and its agent is shut out
	await page.goto('/nodes');
	await machine.click();
	await expect(inspector).toContainText('0 deployments', { timeout: 120_000 });
	await inspector.getByRole('button', { name: 'Remove' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
	await expect(machine).toHaveCount(0);
	await expect.poll(() => agentLog, { timeout: 30_000 }).toContain('no longer knows this node');
	// alone again, the local node leaves the mesh
	await expect
		.poll(() =>
			execFileSync('docker', ['ps', '-q', '--filter', `name=tramline-mesh-${local.id}`], {
				encoding: 'utf8'
			}).trim()
		)
		.toBe('');
});
