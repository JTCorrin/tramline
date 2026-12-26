import { AdapterError, type MachinePort } from './contract';

/** A public port and who may connect to it, in the form firewalls compare and count. */
export interface PortSources {
	port: number;
	/** CIDR blocks with empty host bits, sorted, each once. */
	sources: string[];
}

/** `203.0.113.7` as `203.0.113.7/32`, and `203.0.113.7/24` as `203.0.113.0/24`. */
export function cidr(address: string) {
	const match = address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/);
	const parts = match?.slice(1, 5).map(Number) ?? [];
	const bits = Number(match?.[5] ?? 32);
	if (!match || bits > 32 || parts.some((part) => part > 255)) {
		throw new AdapterError(`${address} isn't an IPv4 address or CIDR range`);
	}
	const value = parts.reduce((sum, part) => sum * 256 + part, 0);
	const start = value - (value % 2 ** (32 - bits));
	return `${[24, 16, 8, 0].map((shift) => Math.floor(start / 2 ** shift) % 256).join('.')}/${bits}`;
}

/** Each port once, by number, with its sources; "anyone" leaves the others out. */
export function portSources(ports: MachinePort[]): PortSources[] {
	const byPort = new Map<number, Set<string>>();
	for (const { port, allow } of ports) {
		// some providers read a rule with no sources as "from anywhere"
		if (!allow.length) throw new AdapterError(`Port ${port} has nobody allowed to connect to it`);
		const sources = byPort.get(port) ?? new Set();
		for (const address of allow) sources.add(cidr(address));
		byPort.set(port, sources);
	}
	return [...byPort]
		.map(([port, sources]) => ({
			port,
			sources: sources.has('0.0.0.0/0') ? ['0.0.0.0/0'] : [...sources].sort()
		}))
		.sort((a, b) => a.port - b.port);
}
