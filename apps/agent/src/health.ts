import type { DesiredState } from '@tramline/contracts';
import type { ContainerRuntime, ManagedContainer } from './runtime';

/** How often a container that passed is checked again: its deployment is live by then. */
export const PASSED_CHECK_MS = 30_000;

/**
 * HTTP healthchecks, run from inside the ingress container. It sits on every
 * environment network, so this works even where the agent can't reach
 * container IPs directly (e.g. Docker Desktop on macOS). A container is
 * checked on every pass until it answers, which is what its deployment waits
 * for, then only now and then.
 */
export class HealthChecker {
	readonly results = new Map<string, boolean>();
	/** When each container last passed, and which start of it that was. */
	#passed = new Map<string, { at: number; startedAt: string | null }>();

	constructor(
		private runtime: ContainerRuntime,
		/** Name of this node's ingress container, which runs the checks. */
		private ingress: () => string,
		private now: () => number = Date.now
	) {}

	async check(desired: DesiredState, containers: ManagedContainer[]) {
		const running = new Map(
			containers.filter((c) => c.status === 'running').map((c) => [c.name, c.startedAt])
		);
		for (const name of this.results.keys()) if (!running.has(name)) this.results.delete(name);
		for (const [name, { startedAt }] of this.#passed) {
			// gone, or restarted: it has to pass again
			if (running.get(name) !== startedAt) this.#passed.delete(name);
		}

		const ingressName = this.ingress();
		const ingressUp = containers.some((c) => c.name === ingressName && c.status === 'running');
		await Promise.all(
			desired.containers
				.filter((c) => c.healthcheckPath && c.port && running.has(c.name))
				.filter((c) => {
					const passed = this.#passed.get(c.name);
					return !passed || this.now() - passed.at >= PASSED_CHECK_MS;
				})
				.map(async (c) => {
					if (!ingressUp) return;
					const url = `http://${c.name}:${c.port}${c.healthcheckPath}`;
					try {
						// busybox wget exits 0 only for 2xx responses
						const { exitCode } = await this.runtime.exec(ingressName, [
							'wget',
							'-q',
							'-O',
							'/dev/null',
							'-T',
							'3',
							url
						]);
						this.#note(c.name, exitCode === 0, running.get(c.name) ?? null);
					} catch {
						this.#note(c.name, false, null);
					}
				})
		);
	}

	#note(name: string, passed: boolean, startedAt: string | null) {
		this.results.set(name, passed);
		if (passed) this.#passed.set(name, { at: this.now(), startedAt });
		else this.#passed.delete(name);
	}
}
