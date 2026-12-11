/**
 * Waits forever, for helpers that sit idle while the agent execs into them.
 * A bare unsettled top-level await isn't enough: with nothing else keeping
 * the event loop alive, Node exits (code 13) and the container with it,
 * killing whatever was exec'd into it (exit 137).
 */
export function idleForever(): Promise<never> {
	setInterval(() => {}, 2 ** 30);
	return new Promise<never>(() => {});
}
