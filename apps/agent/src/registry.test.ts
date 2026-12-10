import type { DesiredMesh, DesiredRegistry, DesiredState } from '@tramline/contracts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Converger } from './converge';
import {
	REGISTRY_GATE_ALIAS,
	registryGateName,
	registryLinkName,
	registryName,
	registryNetwork,
	registryVolume,
	SWEEP_SCRIPT
} from './converge/registry';
import { meshAlias, meshNetworkName } from './mesh';
import { REGISTRY_IMAGE, SOCAT_IMAGE } from './pins';
import { GATE_CONFIG_PATH, type GateConfig } from './registry-gate';
import { desiredContainer, desiredState, FakeRuntime } from './testing';

const mesh: DesiredMesh = {
	address: '10.231.0.1',
	cidr: '10.231.0.0/16',
	listenPort: 51820,
	relay: false,
	peers: [],
	forwards: [],
	links: []
};

const DIGEST = `sha256:${'b'.repeat(64)}`;
const IMAGE = `127.0.0.1:19500/tramline/svc_1@${DIGEST}`;

const client: DesiredRegistry = {
	address: '127.0.0.1:19500',
	meshPort: 19500,
	username: 'node_1',
	password: 'node-1-password',
	host: null
};

const host: DesiredRegistry = {
	...client,
	host: {
		grants: [
			{ username: 'node_1', passwordSha256: 'c'.repeat(64), push: [] },
			{
				username: 'node_2',
				passwordSha256: 'd'.repeat(64),
				push: [{ repository: 'tramline/svc_1', tag: 'dep_2' }]
			}
		],
		sweep: null
	}
};

function setup() {
	const runtime = new FakeRuntime();
	const logs: string[] = [];
	const converger = new Converger(runtime, {
		nodeId: 'node_1',
		agentImage: 'tramline-agent:test',
		mesh: { image: 'tramline-agent:test', privateKey: 'PRIVATE', endpoint: null },
		log: (line) => logs.push(line)
	});
	const desired = (registry: DesiredRegistry | null, extra: Partial<DesiredState> = {}) => ({
		...desiredState([]),
		networks: [meshNetworkName('node_1')],
		mesh,
		registry,
		...extra
	});
	const gateConfig = () =>
		JSON.parse(
			runtime.files.get(`${registryGateName('node_1')}:${GATE_CONFIG_PATH}`)!.toString()
		) as GateConfig;
	return { runtime, converger, desired, logs, gateConfig };
}

describe('the image registry on a node', () => {
	it('reaches the registry through a link on loopback, over the mesh', async () => {
		const { runtime, converger, desired } = setup();
		await converger.run(desired(client));
		const link = runtime.containers.get(registryLinkName('node_1'))!;
		expect(link.spec).toMatchObject({
			image: SOCAT_IMAGE,
			cmd: ['TCP-LISTEN:5000,fork,reuseaddr', `TCP:${meshAlias('node_1')}:19500`],
			network: meshNetworkName('node_1'),
			ports: [{ container: 5000, host: 19500, hostIp: '127.0.0.1' }],
			security: { capabilities: [], readOnlyRootFilesystem: true }
		});
		expect(runtime.containers.has(registryName('node_1'))).toBe(false);

		// and leaves it when there's no registry, or no mesh
		await converger.run(desired(null));
		expect(runtime.containers.has(registryLinkName('node_1'))).toBe(false);
		await converger.run({ ...desired(client), mesh: null });
		expect(runtime.containers.has(registryLinkName('node_1'))).toBe(false);
	});

	it('pulls the install’s images with its own credentials, and others without', async () => {
		const { runtime, converger, desired } = setup();
		await converger.run(
			desired(client, {
				containers: [
					desiredContainer({ image: IMAGE }),
					desiredContainer({ name: 'tl-dep_2-0', deploymentId: 'dep_2', image: 'redis:7' })
				],
				networks: ['tl-env_1', meshNetworkName('node_1')]
			})
		);
		expect(runtime.pullAuth.get(IMAGE)).toEqual({
			username: 'node_1',
			password: 'node-1-password',
			serveraddress: '127.0.0.1:19500'
		});
		expect(runtime.pullAuth.get('redis:7')).toBeUndefined();
	});

	it('hosts it: the registry on a network only its gate shares, the gate in front', async () => {
		const { runtime, converger, desired, gateConfig } = setup();
		await converger.run(desired(host));

		const registry = runtime.containers.get(registryName('node_1'))!;
		expect(registry.spec).toMatchObject({
			image: REGISTRY_IMAGE,
			network: registryNetwork('node_1'),
			aliases: ['registry'],
			volumes: [{ name: registryVolume('node_1'), target: '/var/lib/registry' }],
			env: expect.objectContaining({ REGISTRY_HTTP_RELATIVEURLS: 'true' }),
			security: { capabilities: [] }
		});
		expect(registry.spec.ports).toBeUndefined();
		expect(runtime.volumes.get(registryVolume('node_1'))).toMatchObject({
			'tramline.node': 'node_1',
			'tramline.role': 'registry'
		});

		const gate = runtime.containers.get(registryGateName('node_1'))!;
		expect(gate.spec).toMatchObject({
			image: 'tramline-agent:test',
			cmd: ['registry-gate'],
			network: meshNetworkName('node_1'),
			aliases: [REGISTRY_GATE_ALIAS],
			ports: [{ container: 5000, host: 19500, hostIp: '127.0.0.1' }],
			security: { capabilities: [] }
		});
		expect(gate.networks).toEqual([meshNetworkName('node_1'), registryNetwork('node_1')]);
		expect(gateConfig()).toEqual({
			upstream: 'http://registry:5000',
			readOnly: false,
			grants: host.host!.grants
		});
		expect(runtime.containers.has(registryLinkName('node_1'))).toBe(false);

		// a new build's grant reaches the gate without restarting anything
		const calls = runtime.calls.length;
		const grants = [
			...host.host!.grants,
			{ username: 'node_3', passwordSha256: 'e'.repeat(64), push: [] }
		];
		await converger.run(desired({ ...host, host: { ...host.host!, grants } }));
		expect(gateConfig().grants).toEqual(grants);
		expect(runtime.calls.slice(calls).filter((c) => c.startsWith('run'))).toEqual([]);
	});

	it('cleans up once per request, with pushes held off, then restarts the registry', async () => {
		const { runtime, converger, desired, gateConfig, logs } = setup();
		await converger.run(desired(host));
		let readOnlyDuring: boolean | null = null;
		runtime.onExec = (cmd, { onLine }) => {
			readOnlyDuring = gateConfig().readOnly;
			onLine('stdout', 'untagged tramline/svc_1:dep_0');
			return 0;
		};
		const sweep = {
			id: '2026-12-10',
			keep: [{ repository: 'tramline/svc_1', digest: DIGEST }]
		};
		const swept = desired({ ...host, host: { ...host.host!, sweep } });
		await converger.run(swept);
		await converger.settled();

		const exec = runtime.execs.find((e) => e.container === registryName('node_1'))!;
		expect(exec.cmd).toEqual(['sh', '-c', SWEEP_SCRIPT]);
		expect(exec.env).toEqual({ KEEP: `tramline/svc_1 ${DIGEST}` });
		expect(readOnlyDuring).toBe(true);
		expect(gateConfig().readOnly).toBe(false);
		expect(runtime.calls).toContain(`remove ${registryName('node_1')}`);
		expect(runtime.containers.has(registryName('node_1'))).toBe(true);
		expect(logs).toContain('cleaned up the image registry: removed 1 image');

		// the same request again does nothing
		const execs = runtime.execs.length;
		await converger.run(swept);
		await converger.settled();
		expect(runtime.execs.length).toBe(execs);
	});

	it('keeps the registry as it is when a clean-up fails', async () => {
		const { runtime, converger, desired, gateConfig, logs } = setup();
		await converger.run(desired(host));
		runtime.onExec = () => 1;
		const sweep = { id: 'one', keep: [] };
		await converger.run(desired({ ...host, host: { ...host.host!, sweep } }));
		await converger.settled();
		expect(logs).toContain('cleaning up the image registry exited 1');
		expect(runtime.calls).not.toContain(`remove ${registryName('node_1')}`);
		expect(gateConfig().readOnly).toBe(false);
	});

	it('untags only what isn’t kept, and forgets only manifests it untagged', () => {
		// Distribution's layout on disk: tags and manifest revisions per repository
		const storage = mkdtempSync(path.join(tmpdir(), 'tl-registry-'));
		const repos = path.join(storage, 'docker/registry/v2/repositories');
		const digest = (c: string) => `sha256:${c.repeat(64)}`;
		const tag = (repo: string, name: string, d: string) => {
			mkdirSync(path.join(repos, repo, '_manifests/tags', name, 'current'), { recursive: true });
			writeFileSync(path.join(repos, repo, '_manifests/tags', name, 'current/link'), d);
		};
		const revision = (repo: string, d: string) => {
			const dir = path.join(repos, repo, '_manifests/revisions/sha256', d.slice(7));
			mkdirSync(dir, { recursive: true });
			writeFileSync(path.join(dir, 'link'), d);
			return dir;
		};
		tag('tramline/svc_1', 'dep_1', digest('1'));
		tag('tramline/svc_1', 'dep_2', digest('2'));
		// a rebuild that came out the same as a kept one
		tag('tramline/svc_1', 'dep_3', digest('1'));
		tag('tramline/svc_2', 'dep_4', digest('4'));
		const kept = revision('tramline/svc_1', digest('1'));
		const dropped = revision('tramline/svc_1', digest('2'));
		const child = revision('tramline/svc_1', digest('9'));
		const other = revision('tramline/svc_2', digest('4'));

		const script = SWEEP_SCRIPT.replace('/var/lib/registry', storage).replace(
			'exec registry garbage-collect',
			'echo collected'
		);
		const output = execFileSync('sh', ['-c', script], {
			env: { PATH: process.env.PATH, KEEP: `tramline/svc_1 ${digest('1')}` },
			encoding: 'utf8'
		});
		expect(output.split('\n').filter(Boolean).sort()).toEqual([
			'collected /etc/distribution/config.yml',
			'untagged tramline/svc_1:dep_2',
			'untagged tramline/svc_2:dep_4'
		]);
		const tags = (repo: string) => path.join(repos, repo, '_manifests/tags');
		expect(existsSync(path.join(tags('tramline/svc_1'), 'dep_1'))).toBe(true);
		expect(existsSync(path.join(tags('tramline/svc_1'), 'dep_3'))).toBe(true);
		expect(existsSync(path.join(tags('tramline/svc_1'), 'dep_2'))).toBe(false);
		expect(existsSync(kept)).toBe(true);
		expect(existsSync(dropped)).toBe(false);
		expect(existsSync(other)).toBe(false);
		// a manifest nothing tagged (an index's) is left for the index
		expect(existsSync(child)).toBe(true);
		// never --delete-untagged: it would take those too
		expect(SWEEP_SCRIPT).not.toContain('--delete-untagged');
	});
});
