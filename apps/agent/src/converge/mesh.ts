import type { DesiredState } from '@tramline/contracts';
import {
	MESH_CONFIG_PATH,
	meshAlias,
	meshContainerName,
	meshNetworkName,
	type MeshConfig
} from '../mesh';
import { SOCAT_IMAGE } from '../pins';
import { LABELS, type ContainerRuntime, type ManagedContainer, type RunSpec } from '../runtime';
import { hash } from '../spec';

export interface MeshOptions {
	image: string;
	privateKey: string;
	endpoint: string | null;
}

/**
 * Manages the WireGuard mesh container and socat link containers that bridge
 * environment networks to remote services on other nodes.
 */
export class MeshController {
	#applied: string | null = null;

	constructor(private runtime: ContainerRuntime) {}

	async ensure(
		nodeId: string,
		meshOptions: MeshOptions | undefined,
		desired: DesiredState,
		existing: ManagedContainer[],
		log: (message: string) => void
	): Promise<void> {
		const name = meshContainerName(nodeId);
		const network = meshNetworkName(nodeId);
		const mesh = meshOptions && desired.mesh ? desired.mesh : null;
		const owned = (role: string) => existing.filter((c) => c.labels[LABELS.role] === role);

		const links = new Map(
			(mesh?.links ?? []).map((link) => {
				const spec: RunSpec = {
					name: link.name,
					image: SOCAT_IMAGE,
					cmd: [
						`TCP-LISTEN:${link.port},fork,reuseaddr`,
						`TCP:${meshAlias(nodeId)}:${link.meshPort}`
					],
					env: {},
					network: link.network,
					aliases: [link.alias],
					restart: { name: 'always', maxRetries: 0 },
					security: {
						capabilities: link.port < 1024 ? ['NET_BIND_SERVICE'] : [],
						pidsLimit: 256,
						memoryMb: 64,
						readOnlyRootFilesystem: true
					},
					labels: {
						[LABELS.managed]: 'true',
						[LABELS.node]: nodeId,
						[LABELS.role]: 'link',
						[LABELS.spec]: hash({ link, image: SOCAT_IMAGE })
					}
				};
				return [link.name, spec];
			})
		);
		for (const container of owned('link')) {
			if (links.get(container.name)?.labels[LABELS.spec] !== container.labels[LABELS.spec]) {
				await this.runtime.remove(container.name);
			}
		}

		const current = owned('mesh').find((c) => c.name === name);
		if (!mesh) {
			if (current) {
				log('leaving the mesh');
				await this.runtime.remove(name);
			}
			this.#applied = null;
			return;
		}

		const image = meshOptions!.image;
		const hostPort = Number(meshOptions!.endpoint?.split(':').at(-1)) || mesh.listenPort;
		const spec: RunSpec = {
			name,
			image,
			cmd: ['mesh'],
			env: {},
			network,
			aliases: [meshAlias(nodeId)],
			restart: { name: 'always', maxRetries: 0 },
			ports: [{ container: mesh.listenPort, host: hostPort, protocol: 'udp' }],
			// relaying passes packets between peers, inside this container's namespace only
			sysctls: { 'net.ipv4.ip_forward': '1' },
			security: {
				capabilities: ['NET_ADMIN'],
				pidsLimit: 256,
				memoryMb: 256,
				readOnlyRootFilesystem: false
			},
			labels: {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'mesh',
				[LABELS.spec]: hash({ image, port: mesh.listenPort, hostPort, alias: meshAlias(nodeId) })
			}
		};
		let running = current;
		if (running && running.labels[LABELS.spec] !== spec.labels[LABELS.spec]) {
			await this.runtime.remove(name);
			running = undefined;
		}
		if (!running) {
			if (!(await this.runtime.hasImage(image))) await this.runtime.pull(image);
			log('joining the mesh');
			await this.runtime.run(spec);
			this.#applied = null;
		}
		// it delivers to services on this node through their environment networks
		const joined = new Set(running?.networks ?? [network]);
		for (const f of mesh.forwards) {
			if (f.to === 'local' && !joined.has(f.network)) {
				await this.runtime.connect(name, f.network);
				joined.add(f.network);
			}
		}

		const transitAddress = (await this.runtime.addresses(name))[network];
		if (!transitAddress) throw new Error(`the mesh container has no address on ${network}`);
		const { links: _links, ...rest } = mesh;
		const config = JSON.stringify(
			{ ...rest, privateKey: meshOptions!.privateKey, transitAddress } satisfies MeshConfig,
			null,
			2
		);
		if (config !== this.#applied) {
			await this.runtime.putFile(name, MESH_CONFIG_PATH, Buffer.from(config), 0o600);
			this.#applied = config;
		}

		const present = new Set(
			owned('link')
				.filter((c) => links.get(c.name)?.labels[LABELS.spec] === c.labels[LABELS.spec])
				.map((c) => c.name)
		);
		for (const [linkName, linkSpec] of links) {
			if (present.has(linkName)) continue;
			if (!(await this.runtime.hasImage(SOCAT_IMAGE))) await this.runtime.pull(SOCAT_IMAGE);
			await this.runtime.run(linkSpec);
			// links reach the mesh container over the mesh network
			await this.runtime.connect(linkName, network);
		}
	}
}
