import { isLimited, type DesiredContainer } from '@tramline/contracts';
import { createHash } from 'node:crypto';
import { LABELS, type RunSpec } from './runtime';

/** Docker allows this many restarts for `on_failure` before giving up. */
export const ON_FAILURE_RETRIES = 10;

/**
 * Capabilities workloads keep. Docker's defaults minus NET_RAW (raw sockets,
 * spoofing), MKNOD, AUDIT_WRITE, SETFCAP, SETPCAP and SYS_CHROOT. What is left
 * covers official images that drop root at startup (postgres, redis, mysql).
 */
export const WORKLOAD_CAPABILITIES = [
	'CHOWN',
	'DAC_OVERRIDE',
	'FOWNER',
	'FSETID',
	'KILL',
	'NET_BIND_SERVICE',
	'SETGID',
	'SETUID'
];

/** Stops fork bombs from taking down the node. */
export const WORKLOAD_PIDS_LIMIT = 1024;

export const hash = (value: unknown) =>
	createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/**
 * What decides whether a container is replaced: everything about it but a
 * bucket's keys, which the agent loads into the running Garage instead.
 */
export function specHash(container: DesiredContainer) {
	if (!container.bucket) return hash(container);
	const rest: Partial<DesiredContainer> = { ...container };
	delete rest.bucket;
	return hash(rest);
}

/** The ports a container publishes to some addresses only, as the firewall takes them. */
export const limitedPorts = (container: Pick<DesiredContainer, 'publicPorts'>) =>
	(container.publicPorts ?? []).filter(isLimited).map(({ port, allow }) => ({ port, allow }));

/** Translates a desired container into what Docker should run. */
export function toRunSpec(container: DesiredContainer, nodeId: string): RunSpec {
	return {
		name: container.name,
		image: container.image,
		// arguments for the image's own entrypoint, or a command run in a shell behind it
		cmd: container.args ?? (container.command ? ['/bin/sh', '-c', container.command] : undefined),
		env: container.env,
		network: container.network,
		volumes: container.volumes,
		...(container.publicPorts?.length
			? {
					// IPv4 only: Docker's own proxy relays IPv6, which would hide the client's
					// address and pass the firewall by
					ports: container.publicPorts.map((p) => ({
						container: p.target,
						host: p.port,
						hostIp: '0.0.0.0'
					}))
				}
			: {}),
		...(container.gpus?.length ? { gpus: container.gpus } : {}),
		...(container.files?.length
			? {
					files: container.files.map((f) => ({
						path: f.path,
						content: Buffer.from(f.content),
						mode: 0o644
					}))
				}
			: {}),
		// workloads never get host mounts, so the Docker socket can't leak into them
		security: {
			capabilities: WORKLOAD_CAPABILITIES,
			pidsLimit: WORKLOAD_PIDS_LIMIT,
			memoryMb: container.memoryMb,
			readOnlyRootFilesystem: container.readOnlyRootFilesystem,
			// not part of the spec hash, so running containers keep going until their next deploy
			init: true
		},
		aliases: container.aliases,
		restart:
			container.restartPolicy === 'always'
				? { name: 'always', maxRetries: 0 }
				: container.restartPolicy === 'never'
					? { name: 'no', maxRetries: 0 }
					: { name: 'on-failure', maxRetries: ON_FAILURE_RETRIES },
		labels: {
			[LABELS.managed]: 'true',
			[LABELS.node]: nodeId,
			[LABELS.role]: 'workload',
			// a container is replaced, never mutated, when anything about it changes
			[LABELS.spec]: specHash(container),
			[LABELS.deployment]: container.deploymentId,
			[LABELS.replica]: String(container.replica),
			...(container.volumes.length ? { [LABELS.stateful]: 'true' } : {}),
			...(limitedPorts(container).length
				? { [LABELS.limitedPorts]: JSON.stringify(limitedPorts(container)) }
				: {})
		}
	};
}
