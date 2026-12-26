import type { DesiredState } from '@tramline/contracts';
import { INGRESS_CONFIG_PATH, INGRESS_IMAGE, caddyConfig, ingressName } from '../caddy';
import { LABELS, type ContainerRuntime, type ManagedContainer } from '../runtime';
import { hash } from '../spec';

/**
 * Manages the Caddy ingress container and serializes route reloads so Caddy
 * only marks a config as applied once `caddy reload` exits cleanly.
 */
export class IngressController {
	#routes: Promise<void> = Promise.resolve();
	#applied: string | null = null;
	#up = false;

	constructor(
		private runtime: ContainerRuntime,
		private log: () => (message: string) => void
	) {}

	/**
	 * Hands Caddy its routes: the config is copied into the ingress container
	 * and loaded with `caddy reload`, which reports whether Caddy accepted it.
	 */
	publishRoutes(nodeId: string, desired: DesiredState) {
		const name = ingressName(nodeId);
		const config = JSON.stringify(
			caddyConfig(
				desired.ingress,
				(desired.certificates ?? []).map((c) => c.host)
			),
			null,
			2
		);
		this.#routes = this.#routes.then(async () => {
			if (!this.#up || config === this.#applied) return;
			const log = this.log();
			try {
				await this.runtime.putFile(name, INGRESS_CONFIG_PATH, Buffer.from(config), 0o644);
				const reload = await this.runtime.exec(name, [
					'caddy',
					'reload',
					'--config',
					INGRESS_CONFIG_PATH
				]);
				if (reload.exitCode === 0) this.#applied = config;
				else log(`the ingress refused its routes: ${reload.output.trim().split('\n').at(-1)}`);
			} catch (error) {
				log(
					`updating the ingress failed: ${error instanceof Error ? error.message : String(error)}`
				);
			}
		});
		return this.#routes;
	}

	async ensure(nodeId: string, desired: DesiredState, existing: ManagedContainer[]) {
		const name = ingressName(nodeId);
		const spec = {
			name,
			image: INGRESS_IMAGE,
			// routes are pushed by publishRoutes; --resume brings the last ones back after a restart
			cmd: ['caddy', 'run', '--resume'],
			env: {},
			network: desired.networks[0]!,
			aliases: [],
			restart: { name: 'always' as const, maxRetries: 0 },
			ports: [
				{ container: 80, host: desired.ingress.httpPort },
				...(desired.ingress.tls ? [{ container: 443, host: 443 }] : []),
				// tunnel traffic: only the connector, on this host's network, can reach it
				...(desired.ingress.tunnel
					? [
							{
								container: desired.ingress.tunnel.port,
								host: desired.ingress.tunnel.port,
								hostIp: '127.0.0.1'
							}
						]
					: [])
			],
			// Caddy only needs to bind ports 80/443 inside its container
			security: {
				capabilities: ['NET_BIND_SERVICE'],
				pidsLimit: 256,
				memoryMb: 256,
				readOnlyRootFilesystem: false
			},
			labels: {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'ingress',
				[LABELS.spec]: hash({
					port: desired.ingress.httpPort,
					tls: desired.ingress.tls,
					routes: 'pushed',
					// the key is only there with a tunnel, so other nodes' ingresses aren't recreated
					...(desired.ingress.tunnel ? { tunnelPort: desired.ingress.tunnel.port } : {})
				})
			}
		};

		let ingress = existing.find((c) => c.name === name);
		if (ingress && ingress.labels[LABELS.spec] !== spec.labels[LABELS.spec]) {
			await this.runtime.remove(name);
			ingress = undefined;
		}
		if (!ingress) {
			if (!(await this.runtime.hasImage(INGRESS_IMAGE))) await this.runtime.pull(INGRESS_IMAGE);
			await this.runtime.run(spec);
			// a new ingress starts without routes
			this.#applied = null;
		}
		this.#up = true;
		// the ingress joins every environment network so it can reach (and health-check) services
		const joined = new Set(ingress?.networks ?? [spec.network]);
		for (const network of desired.networks) {
			if (!joined.has(network)) await this.runtime.connect(name, network);
		}
	}
}
