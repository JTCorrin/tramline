import type { DesiredRegistry, DesiredState } from '@tramline/contracts';
import { meshAlias, meshNetworkName } from '../mesh';
import { REGISTRY_IMAGE, SOCAT_IMAGE } from '../pins';
import { GATE_CONFIG_PATH, GATE_PORT, type GateConfig } from '../registry-gate';
import { LABELS, type ContainerRuntime, type ManagedContainer, type RunSpec } from '../runtime';
import { hash } from '../spec';

/**
 * The install's image registry, as one node's agent sees it:
 *
 *   docker (any node) ─▶ 127.0.0.1:19500 ─▶ link ─▶ mesh ══ WireGuard ══▶ mesh
 *        on the registry's node ─▶ gate ─▶ registry (distribution) ─▶ volume
 *
 * On the node that hosts it, the gate listens on 127.0.0.1 there too, so the
 * address is the same everywhere. Docker allows plain HTTP to a registry on
 * loopback; between nodes the mesh encrypts it. Only the gate shares a network
 * with the registry, and it lets each node in with its own password.
 */

export const registryName = (nodeId: string) => `tramline-registry-${nodeId}`;
export const registryGateName = (nodeId: string) => `tramline-registry-gate-${nodeId}`;
export const registryLinkName = (nodeId: string) => `tramline-registry-link-${nodeId}`;
/** The network only the registry and its gate are on. */
export const registryNetwork = (nodeId: string) => `tl-registry-${nodeId}`;
export const registryVolume = (nodeId: string) => `tramline-registry-${nodeId}`;
/** The gate's name on the mesh network, where the mesh container delivers to it. */
export const REGISTRY_GATE_ALIAS = 'registry.mesh.tramline.internal';
/** The registry's name on its own network, where the gate reaches it. */
const UPSTREAM = 'registry';
/** Where Distribution keeps everything, on the volume. */
const STORAGE = '/var/lib/registry';
/** The config the registry image ships with; the environment below adjusts it. */
const REGISTRY_CONFIG = '/etc/distribution/config.yml';

const ROLES = ['registry', 'registry-gate', 'registry-link'] as const;

/**
 * Untags every image the control plane doesn't keep, forgets the manifests
 * only those tags named, then has the registry delete every blob no manifest
 * uses. `KEEP` holds one `repository digest` per line. A manifest an index
 * names is left alone even when untagged, so a kept image never loses a part.
 */
export const SWEEP_SCRIPT = `set -eu
root=${STORAGE}/docker/registry/v2/repositories
if [ -d "$root" ]; then
	cd "$root"
	kept() { printf '%s\\n' "$KEEP" | grep -qxF "$1 $2"; }
	for tags in $(find . -type d -path '*/_manifests/tags'); do
		repo=\${tags#./}
		repo=\${repo%/_manifests/tags}
		dropped=""
		for tag in "$tags"/*; do
			[ -f "$tag/current/link" ] || continue
			digest=$(cat "$tag/current/link")
			kept "$repo" "$digest" && continue
			rm -rf "$tag"
			dropped="$dropped $digest"
			echo "untagged $repo:\${tag##*/}"
		done
		for digest in $dropped; do
			grep -rqxF "$digest" "$tags" 2>/dev/null && continue
			rm -rf "\${tags%/tags}/revisions/sha256/\${digest#sha256:}"
		done
	done
fi
exec registry garbage-collect ${REGISTRY_CONFIG}`;

/** The host port in `127.0.0.1:<port>`. */
export const registryPort = (address: string) => Number(address.split(':').at(-1));

export class RegistryController {
	/** The gate config last written into the gate container. */
	#applied: string | null = null;
	/** The last clean-up done, by its ID. */
	#swept: string | null = null;
	#sweeping: Promise<void> | null = null;
	#readOnly = false;

	constructor(private runtime: ContainerRuntime) {}

	/** Waits for a clean-up in progress (tests). */
	async settled() {
		await this.#sweeping;
	}

	async ensure(
		nodeId: string,
		agentImage: string | undefined,
		desired: DesiredState,
		existing: ManagedContainer[],
		log: (message: string) => void
	) {
		const registry = desired.mesh && agentImage ? (desired.registry ?? null) : null;
		const host = registry?.host ?? null;
		const wanted = new Map<string, RunSpec>();
		if (registry && host) {
			wanted.set(registryName(nodeId), this.#registrySpec(nodeId));
			wanted.set(registryGateName(nodeId), this.#gateSpec(nodeId, agentImage!, registry));
		} else if (registry) {
			wanted.set(registryLinkName(nodeId), this.#linkSpec(nodeId, registry));
		}

		const current = existing.filter((c) =>
			(ROLES as readonly string[]).includes(c.labels[LABELS.role] ?? '')
		);
		// while a clean-up restarts the registry, it's the clean-up's to manage
		const sweeping = !!this.#sweeping;
		for (const container of current) {
			if (sweeping && container.name === registryName(nodeId)) continue;
			if (wanted.get(container.name)?.labels[LABELS.spec] !== container.labels[LABELS.spec]) {
				await this.runtime.remove(container.name);
				if (container.name === registryGateName(nodeId)) this.#applied = null;
			}
		}
		const present = new Set(
			current
				.filter((c) => wanted.get(c.name)?.labels[LABELS.spec] === c.labels[LABELS.spec])
				.map((c) => c.name)
		);
		if (host) await this.runtime.ensureNetwork(registryNetwork(nodeId));
		for (const [name, spec] of wanted) {
			if (present.has(name) || (sweeping && name === registryName(nodeId))) continue;
			if (!(await this.runtime.hasImage(spec.image))) await this.runtime.pull(spec.image);
			if (name === registryName(nodeId)) {
				await this.runtime.ensureVolume(registryVolume(nodeId), {
					[LABELS.managed]: 'true',
					[LABELS.node]: nodeId,
					[LABELS.role]: 'registry'
				});
			}
			log(`starting ${name}`);
			await this.runtime.run(spec);
			if (name === registryGateName(nodeId)) {
				// it reaches the registry on their own network
				await this.runtime.connect(name, registryNetwork(nodeId));
				this.#applied = null;
			}
		}
		if (!registry || !host) {
			this.#applied = null;
			return;
		}

		this.#grants = host.grants;
		await this.#writeGate(nodeId);
		if (host.sweep && host.sweep.id !== this.#swept && !this.#sweeping) {
			const sweep = host.sweep;
			this.#sweeping = this.#sweep(nodeId, sweep, log).finally(() => (this.#sweeping = null));
		}
	}

	#grants: GateConfig['grants'] = [];

	async #writeGate(nodeId: string) {
		const config: GateConfig = {
			upstream: `http://${UPSTREAM}:5000`,
			readOnly: this.#readOnly,
			grants: this.#grants
		};
		const json = JSON.stringify(config);
		if (json === this.#applied) return;
		await this.runtime.putFile(
			registryGateName(nodeId),
			GATE_CONFIG_PATH,
			Buffer.from(json),
			0o600
		);
		this.#applied = json;
	}

	/**
	 * Cleans up with pushes held off: untags what the control plane no longer
	 * keeps, collects the garbage, then restarts the registry, which forgets
	 * what it remembered about blobs that are gone.
	 */
	async #sweep(
		nodeId: string,
		sweep: NonNullable<NonNullable<DesiredRegistry['host']>['sweep']>,
		log: (message: string) => void
	) {
		const name = registryName(nodeId);
		this.#readOnly = true;
		try {
			await this.#writeGate(nodeId);
			const untagged: string[] = [];
			const code = await this.runtime.execStream(name, ['sh', '-c', SWEEP_SCRIPT], {
				env: { KEEP: sweep.keep.map((k) => `${k.repository} ${k.digest}`).join('\n') },
				onLine: (_, line) => {
					if (line.startsWith('untagged ')) untagged.push(line.slice('untagged '.length));
				}
			});
			if (code !== 0) {
				log(`cleaning up the image registry exited ${code}`);
				return;
			}
			const spec = this.#registrySpec(nodeId);
			await this.runtime.remove(name);
			await this.runtime.run(spec);
			this.#swept = sweep.id;
			log(
				untagged.length
					? `cleaned up the image registry: removed ${untagged.length} image${untagged.length === 1 ? '' : 's'}`
					: 'cleaned up the image registry'
			);
		} catch (error) {
			log(
				`cleaning up the image registry failed: ${error instanceof Error ? error.message : String(error)}`
			);
		} finally {
			this.#readOnly = false;
			await this.#writeGate(nodeId).catch(() => {
				// the next converge writes it
				this.#applied = null;
			});
		}
	}

	#registrySpec(nodeId: string): RunSpec {
		const env = {
			REGISTRY_LOG_LEVEL: 'warn',
			REGISTRY_LOG_ACCESSLOG_DISABLED: 'true',
			// Location headers without a host: clients reach it through the gate, at their own address
			REGISTRY_HTTP_RELATIVEURLS: 'true',
			REGISTRY_STORAGE_DELETE_ENABLED: 'true',
			OTEL_TRACES_EXPORTER: 'none'
		};
		return {
			name: registryName(nodeId),
			image: REGISTRY_IMAGE,
			env,
			network: registryNetwork(nodeId),
			aliases: [UPSTREAM],
			restart: { name: 'always', maxRetries: 0 },
			volumes: [{ name: registryVolume(nodeId), target: STORAGE }],
			security: {
				capabilities: [],
				pidsLimit: 256,
				memoryMb: 512,
				readOnlyRootFilesystem: false
			},
			labels: {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'registry',
				[LABELS.spec]: hash({ image: REGISTRY_IMAGE, env })
			}
		};
	}

	#gateSpec(nodeId: string, image: string, registry: DesiredRegistry): RunSpec {
		const port = registryPort(registry.address);
		return {
			name: registryGateName(nodeId),
			image,
			cmd: ['registry-gate'],
			env: {},
			network: meshNetworkName(nodeId),
			aliases: [REGISTRY_GATE_ALIAS],
			restart: { name: 'always', maxRetries: 0 },
			// this node's own Docker comes in on loopback, like every other node's through its link
			ports: [{ container: GATE_PORT, host: port, hostIp: '127.0.0.1' }],
			security: {
				capabilities: [],
				pidsLimit: 128,
				memoryMb: 256,
				// the agent writes its config into it
				readOnlyRootFilesystem: false
			},
			labels: {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'registry-gate',
				[LABELS.spec]: hash({ image, port, mode: 'registry-gate' })
			}
		};
	}

	#linkSpec(nodeId: string, registry: DesiredRegistry): RunSpec {
		const port = registryPort(registry.address);
		return {
			name: registryLinkName(nodeId),
			image: SOCAT_IMAGE,
			cmd: [
				`TCP-LISTEN:${GATE_PORT},fork,reuseaddr`,
				`TCP:${meshAlias(nodeId)}:${registry.meshPort}`
			],
			env: {},
			network: meshNetworkName(nodeId),
			aliases: [],
			restart: { name: 'always', maxRetries: 0 },
			ports: [{ container: GATE_PORT, host: port, hostIp: '127.0.0.1' }],
			security: {
				capabilities: [],
				pidsLimit: 256,
				memoryMb: 64,
				readOnlyRootFilesystem: true
			},
			labels: {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'registry-link',
				[LABELS.spec]: hash({ image: SOCAT_IMAGE, port, meshPort: registry.meshPort })
			}
		};
	}
}

/** Credentials for pulling `image` when it's in the install's registry. */
export function registryAuth(registry: DesiredRegistry | null | undefined, image: string) {
	if (!registry || !image.startsWith(`${registry.address}/`)) return undefined;
	return {
		username: registry.username,
		password: registry.password,
		serveraddress: registry.address
	};
}
