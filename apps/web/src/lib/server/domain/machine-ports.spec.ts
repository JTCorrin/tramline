import { AdapterError, fakeAdapter, FAKE_TOKEN, type MachinePort } from '@tramline/adapter-sdk';
import { DEFAULT_SERVICE_CONFIG, mergeConfig, type PublicPort } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAdapter } from '../adapters/registry';
import { deployment, node } from '../db/schema';
import { join } from '../nodes/registry';
import { grantInstallAdmin, seedCtx } from '../testing';
import * as adapters from './adapters';
import type { Ctx } from './context';
import * as environments from './environments';
import { PORTS_RETRY_FIRST_MS, syncMachinePorts, wantedPorts } from './machine-ports';
import * as nodes from './nodes';
import * as projects from './projects';
import * as services from './services';

const ANYONE = ['0.0.0.0/0'];
const MAIL: MachinePort = { port: 25, allow: ANYONE };
const IMAP: MachinePort = { port: 993, allow: ANYONE };

let fake = fakeAdapter();
type Creds = Parameters<typeof fake.adapter.validate>[0];
const forward = {
	createNode: (c: Creds, spec: never) => fake.adapter.createNode(c, spec),
	listNodes: (c: Creds) => fake.adapter.listNodes(c),
	getNode: (c: Creds, id: string) => fake.adapter.getNode(c, id),
	setEdge: (c: Creds, id: string, open: boolean) => fake.adapter.setEdge!(c, id, open),
	setPorts: (c: Creds, id: string, ports: MachinePort[]) => fake.adapter.setPorts!(c, id, ports)
};
registerAdapter({ ...fake.adapter, ...forward } as never);
registerAdapter({
	...fake.adapter,
	...forward,
	meta: { ...fake.adapter.meta, id: 'fake-open' },
	capabilities: { ...fake.adapter.capabilities, publicPorts: undefined },
	setPorts: undefined
} as never);

beforeEach(() => {
	fake = fakeAdapter();
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

async function setup(adapter = 'fake') {
	const ctx: Ctx = grantInstallAdmin(seedCtx());
	const account = adapters.createAccount(ctx, {
		adapter,
		name: 'Lab',
		credentials: { apiToken: FAKE_TOKEN }
	});
	const machine = await fake.adapter.createNode({ apiToken: FAKE_TOKEN, project: 'default' }, {
		name: 'vps',
		region: 'fake-1',
		offer: 'small'
	} as never);
	const byHand = nodes.createJoinToken(ctx, { name: 'vps' }, 'http://t.test');
	const { nodeId } = join(ctx.db, byHand.token, {
		protocol: 1,
		agentVersion: 'test',
		hostname: 'vps',
		os: 'linux',
		arch: 'amd64',
		cpus: 2,
		memoryMb: 4096,
		docker: { version: '27.0.0' }
	});
	ctx.db
		.update(node)
		.set({ adapter, adapterAccountId: account.id, providerNodeId: machine.id })
		.where(eq(node.id, nodeId))
		.run();
	const project = projects.create(ctx, { name: 'Mail' });
	const env = environments.list(ctx, project.id)[0]!;
	const svc = services.create(ctx, {
		projectId: project.id,
		kind: 'image',
		source: { type: 'image', image: 'mailserver/docker-mailserver' }
	});
	let made = 0;
	const deploy = (
		ports: MachinePort[],
		status: (typeof deployment.$inferInsert)['status'] = 'active'
	) => {
		const publicPorts: PublicPort[] = ports.map((p) => ({ ...p, target: p.port }));
		const id = `dep_${++made}`;
		ctx.db
			.insert(deployment)
			.values({
				id,
				serviceId: svc.id,
				environmentId: env.id,
				nodeId,
				status,
				variables: '',
				config: mergeConfig(DEFAULT_SERVICE_CONFIG, { networking: { publicPorts } }),
				createdAt: new Date(made)
			} as never)
			.run();
		return id;
	};
	const set = (id: string, status: 'active' | 'removed' | 'failed') =>
		ctx.db.update(deployment).set({ status }).where(eq(deployment.id, id)).run();
	const sync = (now?: number) => syncMachinePorts(ctx.db, ctx.secrets, now);
	const summary = () => nodes.list(ctx).find((n) => n.id === nodeId)!.publicPorts;
	return { ctx, nodeId, machine: machine.id, deploy, set, sync, summary };
}

describe("public ports in the provider's firewall", () => {
	it('opens what services deploy, and closes it once nothing uses it', async () => {
		const { machine, deploy, set, sync, summary } = await setup();
		await sync();
		// no ports, so the provider isn't asked anything
		expect(fake.portCalls).toEqual([]);
		expect(summary()).toEqual({ by: 'managed', open: [], error: null });

		const dep = deploy([IMAP, MAIL], 'deploying');
		await sync();
		expect(fake.ports.get(machine)).toEqual([MAIL, IMAP]);
		expect(summary()).toEqual({ by: 'managed', open: [25, 993], error: null });

		// it's asked once, not every few seconds
		set(dep, 'active');
		await sync();
		expect(fake.portCalls).toHaveLength(1);

		set(dep, 'removed');
		await sync();
		await sync();
		expect(fake.ports.has(machine)).toBe(false);
		expect(fake.portCalls).toHaveLength(2);
	});

	it("keeps the old version's ports open during a deploy, with the new one's limits", async () => {
		const { ctx, nodeId, deploy, set } = await setup();
		const old = deploy([MAIL, { port: 9443, allow: ['203.0.113.7'] }]);
		deploy([{ port: 9443, allow: ['198.51.100.2'] }], 'deploying');
		// a failed one never counts
		deploy([IMAP], 'failed');
		expect(wantedPorts(ctx.db, nodeId)).toEqual([MAIL, { port: 9443, allow: ['198.51.100.2'] }]);
		set(old, 'removed');
		expect(wantedPorts(ctx.db, nodeId)).toEqual([{ port: 9443, allow: ['198.51.100.2'] }]);
	});

	it('says why the provider refused, and asks again less and less often', async () => {
		const { machine, deploy, sync, summary } = await setup();
		const setPorts = fake.adapter.setPorts!;
		let asked = 0;
		fake.adapter.setPorts = async () => {
			asked++;
			throw new AdapterError('The API token was rejected');
		};
		deploy([MAIL]);
		await sync(0);
		expect(summary()).toEqual({
			by: 'managed',
			open: [],
			error: 'Lab: The API token was rejected'
		});
		await sync(PORTS_RETRY_FIRST_MS - 1);
		expect(asked).toBe(1);
		await sync(PORTS_RETRY_FIRST_MS);
		expect(asked).toBe(2);
		await sync(PORTS_RETRY_FIRST_MS * 2);
		expect(asked).toBe(2);

		// a new deploy doesn't wait for that
		fake.adapter.setPorts = setPorts;
		deploy([MAIL, IMAP]);
		await sync(PORTS_RETRY_FIRST_MS * 2);
		expect(fake.ports.get(machine)).toEqual([MAIL, IMAP]);
		expect(summary().error).toBeNull();
	});

	it('takes turns with the edge switch, as some providers keep both in one firewall', async () => {
		const { ctx, nodeId, deploy, sync } = await setup();
		const steps: string[] = [];
		let release = () => {};
		fake.adapter.setPorts = async () => {
			steps.push('ports');
			await new Promise<void>((resolve) => (release = resolve));
			steps.push('ports done');
		};
		fake.adapter.setEdge = async () => void steps.push('edge');
		deploy([MAIL]);
		const ports = sync();
		await vi.waitFor(() => expect(steps).toEqual(['ports']));
		const edge = nodes.update(ctx, nodeId, { edge: true });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(steps).toEqual(['ports']);
		release();
		await Promise.all([ports, edge]);
		expect(steps).toEqual(['ports', 'ports done', 'edge']);
	});

	it('leaves them to the person where the provider has no such firewall', async () => {
		const { deploy, sync, summary } = await setup('fake-open');
		deploy([MAIL]);
		await sync();
		expect(fake.portCalls).toEqual([]);
		expect(summary()).toEqual({ by: 'manual', open: [], error: null });
	});
});
