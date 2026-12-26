import { AGENT_PROTOCOL_VERSION, type AgentHello } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { providerDocs } from '../../docs/nav';
import { adapterAccount, deployment, joinToken, node, nodePool, publicTunnel } from '../db/schema';
import { render } from '../docs';
import { NODES_GUIDES } from '../guides/nodes-guides';
import { newId } from '../ids';
import { grantInstallAdmin, seedCtx } from '../testing';
import { listAdapters } from '../adapters/registry';
import * as changes from './changes';
import * as environments from './environments';
import * as guides from './nodes-guides';
import * as projects from './projects';
import * as services from './services';

const hello = (hostname: string): AgentHello => ({
	protocol: AGENT_PROTOCOL_VERSION,
	agentVersion: '1',
	hostname,
	os: 'linux',
	arch: 'x64',
	cpus: 2,
	memoryMb: 2048,
	docker: { version: '28' }
});

function setup() {
	const ctx = grantInstallAdmin(seedCtx());
	const machine = (name: string, values: Partial<typeof node.$inferInsert> = {}) => {
		const id = `node_${name}`;
		ctx.db
			.insert(node)
			.values({ id, name, tokenHash: name, ...values })
			.run();
		return id;
	};
	const online = (id: string) =>
		ctx.db
			.update(node)
			.set({ lastSeenAt: new Date(), info: hello(id) })
			.where(eq(node.id, id))
			.run();
	const account = (adapter: string) => {
		const id = newId('adapterAccount');
		ctx.db.insert(adapterAccount).values({ id, adapter, name: adapter, credentials: 'x' }).run();
		return id;
	};
	const steps = () =>
		guides
			.onCanvas(ctx)[0]!
			.steps.filter((step) => step.done)
			.map((step) => step.id);
	const suggested = () =>
		guides
			.list(ctx)
			.filter((guide) => guide.suggested)
			.map((guide) => guide.id);
	return { ctx, machine, online, account, steps, suggested };
}

describe('guides on the Nodes canvas', () => {
	it('are only for install admins', () => {
		const { ctx } = setup();
		const { id } = guides.add(ctx, { guide: 'add-machine' });
		const other = seedCtx(ctx.db);
		for (const attempt of [
			() => guides.list(other),
			() => guides.onCanvas(other),
			() => guides.add(other, { guide: 'add-machine' }),
			() => guides.update(other, id, {}),
			() => guides.remove(other, id)
		])
			expect(attempt).toThrow("Only this install's admins");
	});

	it('are there once each, in the order they were added, until removed', () => {
		const { ctx } = setup();
		const { id } = guides.add(ctx, { guide: 'public-address' });
		expect(guides.add(ctx, { guide: 'public-address' }).id).toBe(id);
		guides.add(ctx, { guide: 'provider-hetzner' });
		expect(guides.onCanvas(ctx).map((guide) => guide.guide)).toEqual([
			'public-address',
			'provider-hetzner'
		]);
		guides.remove(ctx, id);
		expect(guides.onCanvas(ctx).map((guide) => guide.guide)).toEqual(['provider-hetzner']);
		expect(() => guides.remove(ctx, id)).toThrow('not found');
		expect(() => guides.add(ctx, { guide: 'backups' })).toThrow('not found');
	});

	it('let people tick only what Tramline can’t check, and skip what’s optional', () => {
		const { ctx, steps } = setup();
		const guide = guides.add(ctx, { guide: 'provider-aws' });
		const tick = (id: string, ticked = true) =>
			guides.update(ctx, guide.id, { step: { id, ticked } });
		// done somewhere else, so people say so; connecting the account proves it too
		expect(guide.steps[0]).toMatchObject({ id: 'policy', automatic: false, optional: false });
		tick('policy');
		tick('address');
		expect(steps()).toEqual(['policy', 'address']);
		tick('policy', false);
		expect(steps()).toEqual(['address']);
		expect(() => tick('connect')).toThrow('ticks this step itself');
		expect(() => tick('nope')).toThrow('not found');
	});

	it('about a machine are about the only one, or the one chosen', () => {
		const { ctx, machine } = setup();
		const one = machine('local');
		const guide = guides.add(ctx, { guide: 'empty-machine' });
		expect(guide.machine).toEqual({ id: one, options: [{ id: one, name: 'local' }] });

		const two = machine('box');
		expect(guides.onCanvas(ctx)[0]!.machine!.id).toBeNull();
		expect(guides.update(ctx, guide.id, { nodeId: two }).machine!.id).toBe(two);
		expect(() => guides.update(ctx, guide.id, { nodeId: 'node_x' })).toThrow('not found');
		ctx.db.delete(node).where(eq(node.id, two)).run();
		expect(guides.onCanvas(ctx)[0]!.machine!.id).toBe(one);

		expect(() => guides.add(ctx, { guide: 'empty-machine', nodeId: 'node_x' })).toThrow(
			'not found'
		);
		const other = guides.add(ctx, { guide: 'node-pool', nodeId: one });
		expect(other.machine).toBeNull();
		expect(() => guides.update(ctx, other.id, { nodeId: one })).toThrow('isn’t about a machine');
	});

	it('cover every provider, and send people to parts of the docs that exist', () => {
		const connectable = listAdapters().filter((adapter) => adapter.id !== 'manual');
		expect(NODES_GUIDES.map((guide) => guide.id)).toEqual(
			expect.arrayContaining(connectable.map((adapter) => `provider-${adapter.id}`))
		);
		for (const adapter of connectable) {
			const guide = NODES_GUIDES.find((g) => g.id === `provider-${adapter.id}`)!;
			expect(guide.docs).toBe(providerDocs(adapter.id));
		}
		for (const { steps } of NODES_GUIDES)
			for (const { action } of steps)
				if (action?.type === 'docs')
					expect(render(action.page).headings.map((heading) => heading.id)).toContain(
						action.anchor
					);
	});
});

describe('what each Nodes guide checks', () => {
	it('add a machine at a provider', () => {
		const { ctx, machine, online, account, steps, suggested } = setup();
		guides.add(ctx, { guide: 'provider-hetzner' });
		account('aws');
		expect(steps()).toEqual([]);
		expect(suggested()).not.toContain('provider-hetzner');

		const id = account('hetzner');
		expect(steps()).toEqual(['token', 'connect']);
		expect(suggested()).toContain('provider-hetzner');

		const pending = newId('join');
		ctx.db
			.insert(joinToken)
			.values({
				id: pending,
				tokenHash: 'h',
				name: 'web',
				adapterAccountId: id,
				providerNodeId: '1',
				expiresAt: new Date(Date.now() + 1000)
			})
			.run();
		expect(steps()).toEqual(['token', 'connect', 'machine']);
		expect(suggested()).not.toContain('provider-hetzner');

		ctx.db.update(joinToken).set({ usedAt: new Date() }).run();
		const made = machine('web', { adapterAccountId: id });
		expect(steps()).toEqual(['token', 'connect', 'machine']);
		online(made);
		ctx.settings = { ...ctx.settings, agentUrl: 'https://tramline.example.com' };
		expect(steps()).toEqual(['token', 'address', 'connect', 'machine', 'online']);
	});

	it('add a machine you already have', () => {
		const { ctx, machine, online, account, steps, suggested } = setup();
		machine('local');
		expect(suggested()).toContain('add-machine');
		guides.add(ctx, { guide: 'add-machine' });
		online(machine('cloud', { adapterAccountId: account('hetzner') }));
		expect(steps()).toEqual([]);
		const box = machine('box');
		expect(steps()).toEqual(['join']);
		online(box);
		expect(steps()).toEqual(['join', 'online']);
		expect(suggested()).not.toContain('add-machine');
	});

	it('give Tramline a public address', () => {
		const { ctx, machine, online, account, steps, suggested } = setup();
		expect(suggested()).toContain('public-address');
		guides.add(ctx, { guide: 'public-address' });
		expect(steps()).toEqual([]);
		ctx.db
			.insert(publicTunnel)
			.values({
				id: 'tun_1',
				provider: 'cloudflare',
				hostname: 'tramline.example.com',
				apiToken: 'x',
				accountId: 'a',
				zoneId: 'z',
				zoneName: 'example.com',
				tunnelId: 't',
				dnsRecordId: 'd',
				tunnelToken: 'x',
				originUrl: 'http://localhost:3000'
			})
			.run();
		expect(steps()).toEqual(['token', 'tunnel']);
		expect(suggested()).not.toContain('public-address');
		// a machine in a cloud got through it
		online(machine('cloud', { adapterAccountId: account('hetzner') }));
		expect(steps()).toEqual(['token', 'tunnel', 'connected']);
	});

	it('add and remove machines automatically', () => {
		const { ctx, account, steps, suggested } = setup();
		guides.add(ctx, { guide: 'node-pool' });
		expect(suggested()).not.toContain('node-pool');
		const id = account('hetzner');
		expect(suggested()).toContain('node-pool');
		expect(steps()).toEqual(['connect']);
		ctx.db
			.insert(nodePool)
			.values({
				id: newId('nodePool'),
				name: 'web',
				origin: 'https://tramline.example.com',
				adapterAccountId: id,
				region: 'fsn1',
				offer: 'cx23',
				offerName: 'cx23',
				vcpus: 2,
				memoryMb: 4096,
				minNodes: 0,
				maxNodes: 2
			})
			.run();
		expect(steps()).toEqual(['connect', 'pool']);
		expect(suggested()).not.toContain('node-pool');
	});

	it('move everything off a machine', () => {
		const { ctx, machine, online, steps } = setup();
		const [from, to] = [machine('from'), machine('to')];
		online(from);
		guides.add(ctx, { guide: 'empty-machine', nodeId: from });
		expect(steps()).toEqual([]);
		online(to);
		expect(steps()).toEqual(['elsewhere']);

		const project = projects.create(ctx, { name: 'Shop' });
		const env = environments.list(ctx, project.id)[0]!;
		services.create(ctx, {
			projectId: project.id,
			kind: 'image',
			source: { type: 'image', image: 'nginx' }
		});
		changes.deploy(ctx, env.id);
		ctx.db.update(deployment).set({ status: 'active', nodeId: from }).run();
		ctx.db.update(node).set({ cordoned: true, draining: true }).where(eq(node.id, from)).run();
		expect(steps()).toEqual(['elsewhere', 'drain']);
		ctx.db.update(deployment).set({ status: 'removed' }).run();
		expect(steps()).toEqual(['elsewhere', 'drain', 'empty']);
		expect(guides.onCanvas(ctx)[0]!.finish).toContain('**from**');
	});
});
