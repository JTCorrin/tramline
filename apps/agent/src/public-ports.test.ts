import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Converger } from './converge';
import { hostPorts, portBindings } from './docker';
import {
	FIREWALL_CONFIG_PATH,
	FIREWALL_STATUS_PATH,
	firewallName,
	firewallRules,
	portKey,
	runFirewallDaemon,
	type FirewallConfig,
	type FirewallStatus,
	type LimitedPort
} from './firewall';
import { toRunSpec } from './spec';
import { desiredContainer, desiredState, FakeRuntime } from './testing';

const ANYONE = ['0.0.0.0/0'];
const base: FirewallConfig = {
	workloads: ['172.18.0.0/16'],
	metadataOnly: [],
	exempt: [],
	allow: []
};
const egress = (config: FirewallConfig) =>
	firewallRules(config)
		.split('\n')
		.filter((l) => l.startsWith('-A TL-EGRESS '))
		.map((l) => l.slice('-A TL-EGRESS '.length));

describe('publishing ports', () => {
	it('publishes on IPv4 only, where the client address and the firewall hold', () => {
		const spec = toRunSpec(
			desiredContainer({
				publicPorts: [
					{ port: 25, target: 25, allow: ANYONE },
					{ port: 5000, target: 80, allow: ['203.0.113.7'] }
				]
			}),
			'node_1'
		);
		expect(spec.ports).toEqual([
			{ container: 25, host: 25, hostIp: '0.0.0.0' },
			{ container: 80, host: 5000, hostIp: '0.0.0.0' }
		]);
		// Docker takes them by container port, and several can reach the same one
		expect(portBindings([...spec.ports!, { container: 80, host: 5001 }])).toEqual({
			'25/tcp': [{ HostPort: '25', HostIp: '0.0.0.0' }],
			'80/tcp': [{ HostPort: '5000', HostIp: '0.0.0.0' }, { HostPort: '5001' }]
		});
		expect(toRunSpec(desiredContainer(), 'node_1')).not.toHaveProperty('ports');
	});
});

describe('limiting who connects', () => {
	const to = '-p tcp -m conntrack --ctstate DNAT --ctorigdstport 5000';

	it('drops everyone else, before published ports pass', () => {
		const rules = egress({
			...base,
			ports: [{ port: 5000, allow: ['203.0.113.7', '198.51.100.0/24'] }]
		});
		expect(rules.slice(1, 5)).toEqual([
			`-s 203.0.113.7 ${to} -j RETURN`,
			`-s 198.51.100.0/24 ${to} -j RETURN`,
			`${to} -j DROP`,
			'-m conntrack --ctstate DNAT -j RETURN'
		]);
	});

	it('lets nobody in when no address is valid, and writes nothing else into a rule', () => {
		const rules = egress({
			...base,
			ports: [
				{ port: 5000, allow: ['0.0.0.0/0 -j ACCEPT'] },
				{ port: '1 -j ACCEPT' as unknown as number, allow: ANYONE }
			]
		});
		expect(rules).toContain(`${to} -j DROP`);
		expect(rules.join('\n')).not.toContain('ACCEPT');
	});

	it('says which limits the rules enforce', async () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'tramline-ports-'));
		const file = path.join(dir, 'firewall.json');
		const statusPath = path.join(dir, 'status.json');
		const limit = { port: 5000, allow: ['203.0.113.7'] };
		writeFileSync(file, JSON.stringify({ ...base, ports: [limit] }));
		const abort = new AbortController();
		const daemon = runFirewallDaemon(file, {
			exec: async (cmd, args) => {
				if (!cmd.startsWith('iptables-nft')) throw new Error('not found');
				if (args[0] === '-C') throw new Error('Bad rule');
				return '';
			},
			intervalMs: 5,
			statusPath,
			signal: abort.signal,
			log: () => {}
		});
		await new Promise((resolve) => setTimeout(resolve, 40));
		abort.abort();
		await daemon;
		const status = JSON.parse(readFileSync(statusPath, 'utf8')) as FirewallStatus;
		expect(status.ports).toEqual([portKey(limit)]);
	});
});

describe('starting a service with public ports', () => {
	const LIMITED = { port: 5000, target: 80, allow: ['203.0.113.7'] };

	function setup(image: string | null = 'agent:test', drainMs = 0) {
		const runtime = new FakeRuntime();
		runtime.pulled.add('agent:test');
		let clock = 1_000_000;
		const converger = new Converger(runtime, {
			nodeId: 'node_1',
			log: () => {},
			drainMs,
			now: () => clock,
			...(image ? { firewall: { image } } : {})
		});
		const file = `${firewallName('node_1')}:${FIREWALL_CONFIG_PATH}`;
		const says = (status: object) =>
			runtime.execOutput.set(FIREWALL_STATUS_PATH, JSON.stringify({ detail: null, ...status }));
		return {
			runtime,
			converger,
			says,
			limits: () =>
				(JSON.parse(runtime.files.get(file)!.toString()) as FirewallConfig).ports as
					LimitedPort[] | undefined,
			tick: (ms: number) => (clock += ms)
		};
	}

	it('waits for the firewall before a limited port listens', async () => {
		const { runtime, converger, says, limits } = setup();
		says({ state: 'active', ports: [] });
		const container = desiredContainer({ publicPorts: [LIMITED] });
		const running = converger.run(desiredState([container]));
		await new Promise((resolve) => setTimeout(resolve, 400));
		// the rule is asked for, and the container isn't there yet
		expect(limits()).toEqual([{ port: 5000, allow: ['203.0.113.7'] }]);
		expect(runtime.containers.has(container.name)).toBe(false);
		says({ state: 'active', ports: ['5000 203.0.113.7'] });
		await running;
		expect(runtime.containers.has(container.name)).toBe(true);
	});

	it("doesn't start where the limit can't be enforced", async () => {
		const container = desiredContainer({ publicPorts: [LIMITED] });
		const broken = setup();
		broken.says({ state: 'unsupported', detail: 'no DOCKER-USER chain' });
		await broken.converger.run(desiredState([container]));
		expect(broken.runtime.containers.has(container.name)).toBe(false);
		expect(broken.converger.errors.get(container.name)).toContain('no DOCKER-USER chain');

		const off = setup(null);
		await off.converger.run(desiredState([container]));
		expect(off.runtime.containers.has(container.name)).toBe(false);
		expect(off.converger.errors.get(container.name)).toContain('TRAMLINE_CONTAINMENT=off');
	});

	it("doesn't wait for a port open to anyone", async () => {
		const { runtime, converger, limits, says } = setup();
		says({ state: 'unsupported' });
		const container = desiredContainer({ publicPorts: [{ port: 25, target: 25, allow: ANYONE }] });
		await converger.run(desiredState([container]));
		expect(runtime.containers.has(container.name)).toBe(true);
		expect(limits()).toBeUndefined();
	});

	it('keeps the limit until the old container is gone', async () => {
		const { runtime, converger, says, limits, tick } = setup('agent:test', 10_000);
		says({ state: 'active', ports: ['5000 203.0.113.7'] });
		const old = desiredContainer({ publicPorts: [LIMITED] });
		await converger.run(desiredState([old]));
		// it's no longer wanted, but still listens while it drains
		const empty = { ...desiredState([]), networks: ['tl-env_1'] };
		await converger.run(empty);
		expect(runtime.containers.has(old.name)).toBe(true);
		expect(limits()).toEqual([{ port: 5000, allow: ['203.0.113.7'] }]);
		tick(20_000);
		await converger.run(empty);
		expect(runtime.containers.has(old.name)).toBe(false);
		await converger.run(empty);
		expect(limits()).toBeUndefined();
	});

	it('takes a port over from the old version, once the new limits are in place', async () => {
		const { runtime, converger, says, limits } = setup('agent:test', 10_000);
		says({ state: 'active', ports: ['5000 203.0.113.7'] });
		await converger.run(desiredState([desiredContainer({ publicPorts: [LIMITED] })]));
		const next = desiredContainer({
			name: 'tl-dep_2-0',
			deploymentId: 'dep_2',
			publicPorts: [{ ...LIMITED, allow: ['198.51.100.2'] }]
		});
		runtime.calls = [];
		const running = converger.run(desiredState([next]));
		await new Promise((resolve) => setTimeout(resolve, 400));
		// the old one serves until the firewall has the new limit
		expect(limits()).toEqual([{ port: 5000, allow: ['198.51.100.2'] }]);
		expect(runtime.containers.has('tl-dep_1-0')).toBe(true);
		says({ state: 'active', ports: ['5000 198.51.100.2'] });
		await running;
		expect(runtime.calls.filter((c) => /^(run|stop|remove) tl-dep/.test(c))).toEqual([
			'stop tl-dep_1-0 10',
			'remove tl-dep_1-0',
			'run tl-dep_2-0'
		]);
	});

	it('reads the ports a container was given from Docker', () => {
		expect(
			hostPorts({
				'80/tcp': [{ HostPort: '5080' }, { HostPort: '5081' }],
				'81/tcp': [{ HostPort: '' }],
				'82/tcp': null
			})
		).toEqual([5080, 5081]);
		expect(hostPorts(undefined)).toEqual([]);
	});
});
