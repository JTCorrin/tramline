import type { PortForward } from '@tramline/contracts';
import net from 'node:net';
import { allowlist } from './tcp-proxy';

/**
 * Public ports of a service on another node (`agent.mjs forward <config>`):
 * each connection goes to this node's mesh container, and through the tunnel
 * to the service. What crosses is the service's business, TLS included; only
 * its first line can be ours, which says who the client is.
 */

export type ForwardConfig = Pick<PortForward, 'host' | 'ports'>;

const CONNECT_TIMEOUT_MS = 10_000;
/** So connections whose client is long gone don't pile up. */
const KEEP_ALIVE_MS = 60_000;
const MAX_CONNECTIONS = 1024;
/** So one client can't take every connection there is. */
export const MAX_PER_CLIENT = 100;

/** A PROXY protocol header (version 1), which Postfix, Dovecot, nginx and others read. */
export function proxyHeader(client: { address: string; port: number }, to: net.AddressInfo) {
	const family = net.isIPv4(client.address) ? 'TCP4' : 'TCP6';
	return `PROXY ${family} ${client.address} ${to.address} ${client.port} ${to.port}\r\n`;
}

/** An IPv4 client of a dual-stack socket arrives as ::ffff:a.b.c.d. */
const plain = (address: string) => address.replace(/^::ffff:(?=\d+\.)/, '');

export function createForward(
	host: string,
	{ allow, meshPort, proxyProtocol }: ForwardConfig['ports'][number]
) {
	const allowed = allowlist(allow);
	const open = new Map<string, number>();
	const server = net.createServer({ pauseOnConnect: true, noDelay: true }, (client) => {
		const address = plain(client.remoteAddress ?? '');
		const count = open.get(address) ?? 0;
		// a client that has already gone has no address
		if (!address || !allowed(address) || count >= MAX_PER_CLIENT) return client.destroy();
		open.set(address, count + 1);
		client.setKeepAlive(true, KEEP_ALIVE_MS);

		const header = proxyProtocol
			? proxyHeader(
					{ address, port: client.remotePort! },
					{ address: plain(client.localAddress!), port: client.localPort!, family: '' }
				)
			: null;
		const upstream = net.connect({ host, port: meshPort, noDelay: true, keepAlive: true });
		upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy());
		client.on('error', () => client.destroy());
		upstream.on('error', () => upstream.destroy());
		client.on('close', () => {
			const left = open.get(address)! - 1;
			if (left) open.set(address, left);
			else open.delete(address);
			upstream.destroy();
		});
		upstream.on('close', () => client.destroy());
		upstream.once('connect', () => {
			upstream.setTimeout(0);
			// before anything the client says, or the service would take that for the header
			if (header) upstream.write(header);
			client.pipe(upstream).pipe(client);
		});
	});
	server.maxConnections = MAX_CONNECTIONS;
	return server;
}

export async function runForwards(
	config: ForwardConfig,
	log: (line: string) => void = console.log
): Promise<net.Server[]> {
	return Promise.all(
		config.ports.map(async (port) => {
			const server = createForward(config.host, port);
			await new Promise<void>((resolve, reject) => {
				server.once('error', reject);
				server.listen(port.port, '0.0.0.0', resolve);
			});
			log(
				`[forward] port ${port.port} → ${config.host}:${port.meshPort} (${port.allow.join(', ')})`
			);
			return server;
		})
	);
}
