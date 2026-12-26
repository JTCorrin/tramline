import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Converger } from './converge';
import { createForward, MAX_PER_CLIENT, proxyHeader, runForwards } from './port-forward';
import { LABELS } from './runtime';
import { desiredContainer, desiredState, FakeRuntime } from './testing';

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

const listen = async (server: net.Server) => {
	closers.push(() => server.close());
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return (server.address() as net.AddressInfo).port;
};

/** A service that greets, as mail servers do, and keeps what it's told. */
async function service() {
	const received: string[] = [];
	const port = await listen(
		net.createServer((socket) => {
			closers.push(() => socket.destroy());
			socket.on('error', () => {});
			socket.write('220 hello\r\n');
			socket.on('data', (chunk) => received.push(chunk.toString()));
		})
	);
	return { port, received };
}

const forward = async (meshPort: number, { allow = ['0.0.0.0/0'], proxyProtocol = false } = {}) =>
	listen(createForward('127.0.0.1', { port: 25, meshPort, allow, proxyProtocol }));

async function client(port: number) {
	const socket = net.connect(port, '127.0.0.1');
	const got = { text: '', closed: false, socket };
	closers.push(() => socket.destroy());
	socket.on('error', () => {});
	socket.on('data', (chunk) => (got.text += chunk));
	socket.on('close', () => (got.closed = true));
	await new Promise<void>((resolve) => socket.once('connect', resolve));
	return got;
}

describe('a forwarded port', () => {
	it('carries a connection both ways, untouched', async () => {
		const { port, received } = await service();
		const c = await client(await forward(port));
		await vi.waitFor(() => expect(c.text).toBe('220 hello\r\n'));
		c.socket.write('EHLO me\r\n');
		await vi.waitFor(() => expect(received.join('')).toBe('EHLO me\r\n'));
	});

	it('says who the client is first, whatever the client says', async () => {
		const { port, received } = await service();
		const listening = await forward(port, { proxyProtocol: true });
		const c = await client(listening);
		c.socket.write('PROXY TCP4 10.0.0.1 10.0.0.2 1 2\r\n');
		await vi.waitFor(() => expect(received.join('')).toContain('10.0.0.1'));
		expect(received.join('')).toBe(
			`PROXY TCP4 127.0.0.1 127.0.0.1 ${c.socket.localPort} ${listening}\r\n` +
				'PROXY TCP4 10.0.0.1 10.0.0.2 1 2\r\n'
		);
		expect(
			proxyHeader({ address: '2001:db8::1', port: 1 }, { address: '::1', port: 2, family: 'IPv6' })
		).toBe('PROXY TCP6 2001:db8::1 ::1 1 2\r\n');
	});

	it('closes on clients that are not allowed, and never reaches the service', async () => {
		const { port, received } = await service();
		const c = await client(await forward(port, { allow: ['203.0.113.0/24'], proxyProtocol: true }));
		await vi.waitFor(() => expect(c.closed).toBe(true));
		expect(c.text + received.join('')).toBe('');
	});

	it('closes the client when the service cannot be reached', async () => {
		const free = await listen(net.createServer());
		closers.pop()!();
		const c = await client(await forward(free));
		await vi.waitFor(() => expect(c.closed).toBe(true));
	});

	it('gives one client only so many connections, and them back once they end', async () => {
		const { port } = await service();
		const listening = await forward(port);
		const all = await Promise.all(Array.from({ length: MAX_PER_CLIENT }, () => client(listening)));
		await vi.waitFor(() => expect(all.every((c) => c.text)).toBe(true));
		const more = await client(listening);
		await vi.waitFor(() => expect(more.closed).toBe(true));
		all[0]!.socket.destroy();
		await vi.waitFor(async () => {
			const again = await client(listening);
			await vi.waitFor(() => expect(again.text).toBe('220 hello\r\n'), { timeout: 200 });
		});
	});

	it('listens on every port of a service', async () => {
		const { port } = await service();
		const log: string[] = [];
		const ports = [{ port: 0, meshPort: port, allow: ['127.0.0.1'], proxyProtocol: false }];
		const [server] = await runForwards({ host: '127.0.0.1', ports }, (line) => log.push(line));
		closers.push(() => server!.close());
		const c = await client((server!.address() as net.AddressInfo).port);
		await vi.waitFor(() => expect(c.text).toBe('220 hello\r\n'));
		expect(log).toEqual([`[forward] port 0 → 127.0.0.1:${port} (127.0.0.1)`]);
	});
});

describe('on a node', () => {
	const mail = {
		name: 'tl-fwd-env_1-svc_1',
		host: 'node_1.mesh.tramline.internal',
		network: 'tl-mesh-node_1',
		ports: [{ port: 25, meshPort: 20_001, allow: ['0.0.0.0/0'], proxyProtocol: true }]
	};
	const setup = () => {
		const runtime = new FakeRuntime();
		const converger = new Converger(runtime, {
			nodeId: 'node_1',
			drainMs: 0,
			agentImage: 'tramline-agent:1'
		});
		const running = async () =>
			(await runtime.list()).filter((c) => c.labels[LABELS.role] === 'port-forward');
		return { runtime, converger, running };
	};
	const state = (portForwards: (typeof mail)[], containers = desiredState([]).containers) => ({
		...desiredState(containers),
		networks: ['tl-mesh-node_1'],
		portForwards
	});

	it('one container per service opens its ports, is kept, and goes with them', async () => {
		const { runtime, converger, running } = setup();
		await converger.run(state([mail]));
		const [first] = await running();
		expect(first!.name).toBe(mail.name);
		const spec = runtime.containers.get(mail.name)!.spec;
		expect(spec).toMatchObject({
			cmd: ['forward', JSON.stringify({ host: mail.host, ports: mail.ports })],
			network: 'tl-mesh-node_1',
			ports: [{ container: 25, host: 25, hostIp: '0.0.0.0' }],
			security: { capabilities: ['NET_BIND_SERVICE'], readOnlyRootFilesystem: true }
		});
		const runs = () => runtime.calls.filter((c) => c.startsWith(`run ${mail.name}`)).length;
		await converger.run(state([mail]));
		expect(runs()).toBe(1);
		await converger.run(
			state([{ ...mail, ports: [{ ...mail.ports[0]!, allow: ['203.0.113.7'] }] }])
		);
		expect(runs()).toBe(2);
		await converger.run(state([]));
		expect(await running()).toEqual([]);
	});

	it('lets go of a port before a container here takes it', async () => {
		const { runtime, converger } = setup();
		await converger.run(state([mail]));
		const own = desiredContainer({
			publicPorts: [{ port: 25, target: 25, allow: ['0.0.0.0/0'] }]
		});
		await converger.run(state([], [own]));
		const at = (call: string) => runtime.calls.findIndex((c) => c.startsWith(call));
		expect(at(`remove ${mail.name}`)).toBeGreaterThan(-1);
		expect(at(`remove ${mail.name}`)).toBeLessThan(at(`run ${own.name}`));
	});
});
