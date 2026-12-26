import Docker from 'dockerode';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Agent } from './agent';
import { ControlPlane } from './client';
import { DockerRuntime } from './docker';
import { enroll, nodeTokenFile } from './enroll';
import { DEFAULT_MESH_IMAGE } from './mesh';
import { ControlPlaneUpdater } from './control-plane-update';
import { ownContainerId, ownImage, SelfUpdater, swapAgent } from './self-update';
import { idleForever } from './idle';

/** Published images are stamped with their commit. */
const VERSION = process.env.TRAMLINE_AGENT_VERSION || '0.1.0';

// TCP proxies run this same program in proxy mode
if (process.argv[2] === 'proxy') {
	const { runTcpProxy } = await import('./tcp-proxy');
	await runTcpProxy(JSON.parse(process.argv[3]!));
	await new Promise(() => {});
}

// and so do public ports of services on other nodes, in forward mode
if (process.argv[2] === 'forward') {
	const { runForwards } = await import('./port-forward');
	await runForwards(JSON.parse(process.argv[3]!));
	await new Promise(() => {});
}

// the mesh container runs this same program in mesh mode
if (process.argv[2] === 'mesh') {
	const { runMeshDaemon } = await import('./mesh-daemon');
	const { MESH_CONFIG_PATH } = await import('./mesh');
	await runMeshDaemon(MESH_CONFIG_PATH);
}

// the image registry's gate runs this same program in registry-gate mode
if (process.argv[2] === 'registry-gate') {
	const { runRegistryGate } = await import('./registry-gate');
	await runRegistryGate();
}

// volume transfers between nodes run this same program in a helper: idle, then
// `transfer <probe|send|receive>` run inside it (see transfers.ts)
if (process.argv[2] === 'transfer-idle') {
	await idleForever();
}
if (process.argv[2] === 'transfer') {
	const { runTransfer } = await import('./transfer');
	process.exit(await runTransfer(process.argv[3]));
}

// the firewall container runs this same program in firewall mode
if (process.argv[2] === 'firewall') {
	const { runFirewallDaemon, FIREWALL_CONFIG_PATH } = await import('./firewall');
	await runFirewallDaemon(FIREWALL_CONFIG_PATH);
}

// the SSH watcher runs this same program in sshwatch mode
if (process.argv[2] === 'sshwatch') {
	const { runSshWatch } = await import('./sshwatch');
	await runSshWatch();
}

// the spot watcher runs this same program in spotwatch mode
if (process.argv[2] === 'spotwatch') {
	const { runSpotWatch } = await import('./spotwatch');
	await runSpotWatch(process.argv[3]);
	// only an unknown protocol gets here: it said so, and stays put rather than restart over and over
	await idleForever();
}

// the object browser's relay container runs this same program: idle in relay mode, and once
// per request in relay-request mode
if (process.argv[2] === 'relay') {
	await idleForever();
}
if (process.argv[2] === 'relay-request') {
	const { runRelayRequest } = await import('./bucket-relay');
	await runRelayRequest();
	process.exit(0);
}

if (process.argv[2] === 'relay-transfer') {
	const { runRelayTransfer } = await import('./bucket-relay');
	process.exit(await runRelayTransfer());
}

// the helper that swaps in a newer agent runs this same program in update mode
if (process.argv[2] === 'update') {
	try {
		await swapAgent(new Docker(), process.argv[3]!, process.argv[4]!);
		process.exit(0);
	} catch (error) {
		console.error(`[update] ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}

const url = process.env.TRAMLINE_URL ?? 'http://localhost:5173';
const stateDir =
	process.env.TRAMLINE_AGENT_STATE_DIR ?? path.join(os.homedir(), '.tramline', 'agent');
const localTokenFile =
	process.env.TRAMLINE_AGENT_TOKEN_FILE ?? path.resolve('../web/data/local-agent.token');

/**
 * The token comes from the environment; from enrolling with a join token (or
 * the node token saved when it did); or, for the agent next to the control
 * plane, from a file the control plane writes on first boot.
 */
async function token(agent: Agent) {
	if (process.env.TRAMLINE_AGENT_TOKEN) return process.env.TRAMLINE_AGENT_TOKEN.trim();
	if (process.env.TRAMLINE_JOIN_TOKEN || existsSync(nodeTokenFile(stateDir))) {
		return enroll({
			url,
			joinToken: process.env.TRAMLINE_JOIN_TOKEN ?? '',
			stateDir,
			describe: () => agent.describe()
		});
	}
	for (let waited = 0; ; waited++) {
		try {
			return readFileSync(localTokenFile, 'utf8').trim();
		} catch {
			if (waited === 0) console.log(`[agent] waiting for a token at ${localTokenFile}`);
			await new Promise((resolve) => setTimeout(resolve, 1_000));
		}
	}
}

const client = new ControlPlane(url, '');
const runtime = new DockerRuntime();
const docker = new Docker();
const self = await ownImage(docker, ownContainerId());

const agent = new Agent({
	runtime,
	client,
	onUnauthorized: () => {
		if (process.env.TRAMLINE_AGENT_TOKEN) return;
		if (existsSync(nodeTokenFile(stateDir))) {
			console.log('[agent] Tramline no longer knows this node; was it removed?');
			return;
		}
		// the control plane rewrites the file when it rotates the local node's token
		try {
			client.token = readFileSync(localTokenFile, 'utf8').trim();
		} catch {
			// keep the old token; the next attempt will say so again
		}
	},
	stateDir,
	version: VERSION,
	buildMemoryMb: Number(process.env.TRAMLINE_BUILD_MEMORY_MB) || undefined,
	// TRAMLINE_MESH=off for an agent that should never run the mesh container
	mesh:
		process.env.TRAMLINE_MESH === 'off'
			? undefined
			: {
					// the exact image this agent runs, so the mesh and proxies move with it on an update
					image: self?.id ?? process.env.TRAMLINE_MESH_IMAGE ?? DEFAULT_MESH_IMAGE,
					endpoint: process.env.TRAMLINE_MESH_ENDPOINT || null
				},
	// TRAMLINE_CONTAINMENT=off leaves service containers able to reach the LAN, the mesh and the host
	firewall:
		process.env.TRAMLINE_CONTAINMENT === 'off'
			? undefined
			: { image: self?.id ?? process.env.TRAMLINE_MESH_IMAGE ?? DEFAULT_MESH_IMAGE },
	// the object browser's relay to self-hosted buckets runs the agent's image too
	bucketRelay: { image: self?.id ?? process.env.TRAMLINE_MESH_IMAGE ?? DEFAULT_MESH_IMAGE },
	// TRAMLINE_SSH_WATCH=off stops reading failed SSH logins from the host's auth log
	sshWatch:
		process.env.TRAMLINE_SSH_WATCH === 'off'
			? undefined
			: { image: self?.id ?? process.env.TRAMLINE_MESH_IMAGE ?? DEFAULT_MESH_IMAGE },
	// an agent Docker Compose runs is updated with the control plane, not on its own
	selfUpdate:
		self && !self.compose ? new SelfUpdater(runtime, { stateDir, image: self }) : undefined,
	controlPlaneUpdate:
		self?.compose && process.env.TRAMLINE_CONTROL_PLANE_UPDATE !== 'off'
			? new ControlPlaneUpdater(runtime, docker, {
					stateDir,
					self: { ...self, compose: self.compose }
				})
			: undefined
});

try {
	client.token = await token(agent);
} catch (error) {
	console.error(`[agent] ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}

// liveness probe for supervisors and the e2e harness
const health = createServer((_, res) => {
	res.setHeader('content-type', 'application/json');
	res.end(
		JSON.stringify({
			ok: !agent.stopped,
			revision: agent.desired?.revision ?? null,
			dockerError: agent.dockerError
		})
	);
});
health.listen(Number(process.env.TRAMLINE_AGENT_HEALTH_PORT ?? 7171), '127.0.0.1');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => {
		agent.stop();
		health.close();
		process.exit(0);
	});
}

console.log(`[agent] tramline agent ${VERSION} starting`);
await agent.start();
