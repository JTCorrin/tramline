import { AdapterError, fakeAdapter, FAKE_TOKEN, type NodeSpec } from '@tramline/adapter-sdk';
import type { AgentHello } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listAdapters, registerAdapter } from '../adapters/registry';
import { adapterAccount, joinToken, node as nodeTable, nodeMetric } from '../db/schema';
import { MACHINE_BACK_MS, MACHINE_WORKING_MS } from '../nodes/machine-action';
import { join, recordHello } from '../nodes/registry';
import { evaluateAlerts } from '../metrics/alerts';
import { grantInstallAdmin, seedCtx } from '../testing';
import * as adapters from './adapters';
import type { Ctx } from './context';
import * as nodes from './nodes';

const hello: AgentHello = {
	protocol: 1,
	agentVersion: 'test',
	hostname: 'vm',
	os: 'linux',
	arch: 'amd64',
	cpus: 2,
	memoryMb: 4096,
	docker: { version: '27.0.0' },
	gpus: [{ model: 'NVIDIA L4', vramMb: 23_034 }]
};

// one fake on the registry; each test sees its machines through `fake`
let fake = fakeAdapter();
let created: NodeSpec[] = [];
type Creds = Parameters<typeof fake.adapter.validate>[0];
registerAdapter({
	...fake.adapter,
	createNode: (creds: Creds, spec: NodeSpec) => fake.adapter.createNode(creds, spec),
	destroyNode: (creds: Creds, id: string) => fake.adapter.destroyNode(creds, id),
	listNodes: (creds: Creds) => fake.adapter.listNodes(creds),
	getNode: (creds: Creds, id: string) => fake.adapter.getNode(creds, id),
	setEdge: (creds: Creds, id: string, open: boolean) => fake.adapter.setEdge!(creds, id, open),
	resizeDisk: (creds: Creds, id: string, sizeGb: number) =>
		fake.adapter.resizeDisk!(creds, id, sizeGb),
	restart: (creds: Creds, id: string) => fake.adapter.restart!(creds, id),
	listOffers: (creds: Creds, region: string) => fake.adapter.listOffers(creds, region),
	resize: (creds: Creds, id: string, offer: string) => fake.adapter.resize!(creds, id, offer)
} as never);
// a provider whose firewall Tramline leaves to the person
registerAdapter({
	...fakeAdapter({ onCreate: (spec) => created.push(spec) }).adapter,
	meta: { ...fake.adapter.meta, id: 'fake-open' },
	capabilities: {
		...fake.adapter.capabilities,
		edgePorts: false,
		diskResize: false,
		restart: false,
		resize: undefined
	},
	setEdge: undefined,
	resizeDisk: undefined,
	restart: undefined,
	resize: undefined
} as never);

/** A size bigger than the fake's Small, for resizing to. */
const MEDIUM = {
	id: 'medium',
	name: 'Medium',
	vcpus: 4,
	memoryMb: 8192,
	diskGb: 80,
	arch: 'amd64' as const,
	gpu: null,
	hourly: 0.02,
	spotHourly: 0.008,
	egressPerGb: 0.01
};

// a provider that only moves machines to bigger sizes, and grows their disks with them
registerAdapter({
	...fakeAdapter({ onCreate: (spec) => created.push(spec), extraOffers: [MEDIUM] }).adapter,
	meta: { ...fake.adapter.meta, id: 'fake-grow' },
	capabilities: {
		...fake.adapter.capabilities,
		resize: { shrink: false, growsDisk: true, addressMayChange: false }
	}
} as never);

// a provider that only makes on-demand machines
registerAdapter({
	...fakeAdapter({ onCreate: (spec) => created.push(spec) }).adapter,
	meta: { ...fake.adapter.meta, id: 'fake-on-demand' },
	capabilities: { ...fake.adapter.capabilities, spot: false }
} as never);

beforeEach(() => {
	fake = fakeAdapter({ onCreate: (spec) => created.push(spec) });
	created = [];
});

const good = { apiToken: FAKE_TOKEN, project: 'lab' };

function setup() {
	const ctx = grantInstallAdmin(seedCtx());
	const account = adapters.createAccount(ctx, {
		adapter: 'fake',
		name: 'Fake lab',
		credentials: good
	});
	return { ctx, account };
}

const provision = (ctx: Ctx, account: string, name = 'gpu-1') =>
	adapters.provision(ctx, { account, name, region: 'fake-1', offer: 'gpu' }, 'http://t.test');

describe('adapter accounts', () => {
	it('lists the adapters with forms generated from their credentials', () => {
		const fakeInfo = listAdapters().find((a) => a.id === 'fake')!;
		expect(fakeInfo.fields.map((f) => [f.key, f.secret])).toEqual([
			['apiToken', true],
			['project', false]
		]);
		expect(
			listAdapters()
				.find((a) => a.id === 'proxmox')
				?.fields.map((f) => f.key)
		).toContain('fingerprint');
		expect(listAdapters().find((a) => a.id === 'manual')).toMatchObject({
			fields: [],
			capabilities: { autoProvision: false }
		});
	});

	it('stores credentials encrypted and never returns secrets', () => {
		const { ctx, account } = setup();
		expect(account.credentials).toEqual({ project: 'lab' });
		const row = ctx.db.select().from(adapterAccount).get()!;
		expect(row.credentials).not.toContain(FAKE_TOKEN);

		// a blank secret keeps the saved one
		const renamed = adapters.updateAccount(ctx, account.id, {
			name: 'Lab',
			credentials: { apiToken: '', project: 'other' }
		});
		expect(renamed).toMatchObject({ name: 'Lab', credentials: { project: 'other' } });
		expect(
			JSON.parse(ctx.secrets.decrypt(ctx.db.select().from(adapterAccount).get()!.credentials))
		).toEqual({
			apiToken: FAKE_TOKEN,
			project: 'other'
		});
	});

	it('is for install admins only, and refuses unknown adapters and duplicate names', () => {
		const { ctx } = setup();
		const outsider = seedCtx(ctx.db);
		expect(() => adapters.listAccounts(outsider)).toThrow("Only this install's admins");
		expect(() =>
			adapters.createAccount(ctx, { adapter: 'nimbus', name: 'x', credentials: {} })
		).toThrow('There is no nimbus adapter');
		expect(() =>
			adapters.createAccount(ctx, { adapter: 'manual', name: 'x', credentials: {} })
		).toThrow('need no account');
		expect(() =>
			adapters.createAccount(ctx, { adapter: 'fake', name: 'Fake lab', credentials: good })
		).toThrow('already an account called Fake lab');
		expect(() =>
			adapters.createAccount(ctx, { adapter: 'fake', name: 'y', credentials: { project: 'p' } })
		).toThrow();
	});

	it('tests the connection, reporting what the provider said', async () => {
		const { ctx, account } = setup();
		await expect(adapters.testAccount(ctx, account.id)).resolves.toEqual({ ok: true });
		adapters.updateAccount(ctx, account.id, {
			credentials: { apiToken: 'revoked', project: 'lab' }
		});
		await expect(adapters.testAccount(ctx, account.id)).rejects.toThrow(
			'Fake lab: The API token was rejected'
		);
	});

	it('lists regions and sizes, GPUs included', async () => {
		const { ctx, account } = setup();
		expect(await adapters.regions(ctx, account.id)).toEqual([
			{ id: 'fake-1', name: 'Fake Region 1' }
		]);
		const sizes = await adapters.offers(ctx, account.id, 'fake-1');
		expect(sizes.find((o) => o.id === 'gpu')?.gpu).toEqual({
			model: 'NVIDIA L4',
			count: 1,
			vramGb: 24
		});
	});
	it("lists where an account's storage can make buckets, for install admins", async () => {
		const { ctx, account } = setup();
		expect(await adapters.storageRegions(ctx, account.id)).toEqual([
			{ id: 'fake-1', name: 'Fake Region 1' }
		]);
		const member = seedCtx(ctx.db);
		await expect(adapters.storageRegions(member, account.id)).rejects.toThrow(/install's admins/);
		expect(listAdapters().find((a) => a.id === 'fake')?.storage).toEqual({
			keyScope: 'service',
			encryptedAtRest: true,
			note: null
		});
	});
});

describe('provisioning a node', () => {
	it('quotes YAML-like hostnames in seed metadata', async () => {
		const { ctx, account } = setup();
		const started = await provision(ctx, account.id, 'null');
		const seedId = created[0]!.seedUrl.match(/\/seed\/([^/]+)\/$/)![1]!;
		expect(adapters.seedFile(ctx.db, ctx.secrets, seedId, 'meta-data')).toBe(
			`instance-id: ${started.id}\nlocal-hostname: "null"\n`
		);
	});

	it('creates a machine that enrolls itself, linked to the account that made it', async () => {
		const { ctx, account } = setup();
		const started = await provision(ctx, account.id);
		expect(started.machine).toMatchObject({ name: 'gpu-1', status: 'provisioning' });

		const spec = created[0]!;
		expect(spec.userData).toContain(`--token '${spec.install.token}'`);

		// a machine that can only be handed a URL fetches the same user data from its seed
		const seedId = spec.seedUrl.match(/\/seed\/([^/]+)\/$/)![1]!;
		expect(spec.seedUrl).toBe(`http://localhost:5173/api/agent/v1/seed/${seedId}/`);
		expect(adapters.seedFile(ctx.db, ctx.secrets, seedId, 'user-data')).toBe(spec.userData);
		expect(adapters.seedFile(ctx.db, ctx.secrets, seedId, 'meta-data')).toBe(
			`instance-id: ${started.id}\nlocal-hostname: "gpu-1"\n`
		);
		expect(adapters.seedFile(ctx.db, ctx.secrets, seedId, 'vendor-data')).toBe('');
		expect(adapters.seedFile(ctx.db, ctx.secrets, seedId, 'secrets')).toBeNull();
		expect(adapters.seedFile(ctx.db, ctx.secrets, 'guessed', 'user-data')).toBeNull();
		const later = new Date(Date.now() + 2 * 3600_000);
		expect(adapters.seedFile(ctx.db, ctx.secrets, seedId, 'user-data', later)).toBeNull();
		expect(spec.install.url).toBe('http://localhost:5173');
		expect(adapters.provisioning(ctx)).toEqual([
			expect.objectContaining({
				name: 'gpu-1',
				machine: started.machine.id,
				offer: 'gpu',
				expired: false
			})
		]);
		expect(adapters.listAccounts(ctx)[0]!.nodes).toBe(1);

		// the machine boots and its agent joins; its seed, which held the token, goes
		join(ctx.db, spec.install.token, hello);
		expect(adapters.provisioning(ctx)).toEqual([]);
		expect(adapters.seedFile(ctx.db, ctx.secrets, seedId, 'user-data')).toBeNull();
		const node = nodes.list(ctx).find((n) => n.name === 'gpu-1')!;
		expect(node).toMatchObject({
			adapter: 'fake',
			account: { id: account.id, name: 'Fake lab' },
			gpus: [{ model: 'NVIDIA L4', vramMb: 23_034 }]
		});

		// an account with nodes can't go; removing the node destroys its machine
		expect(() => adapters.removeAccount(ctx, account.id)).toThrow('still has 1 node');
		await nodes.remove(ctx, node.id);
		expect(fake.machines.size).toBe(0);
		adapters.removeAccount(ctx, account.id);
		expect(adapters.listAccounts(ctx)).toEqual([]);
	});

	it('makes a spot machine when asked, and only where the provider makes them', async () => {
		const { ctx, account } = setup();
		await adapters.provision(
			ctx,
			{ account: account.id, name: 'cheap', region: 'fake-1', offer: 'small', spot: true },
			'http://t.test'
		);
		expect(created[0]).toMatchObject({ name: 'cheap', spot: true });
		join(ctx.db, created[0]!.install.token, hello);
		expect(nodes.list(ctx).find((n) => n.name === 'cheap')).toMatchObject({
			spot: true,
			reclaimedAt: null
		});
		// an on-demand machine doesn't say spot at all
		await provision(ctx, account.id);
		expect(created[1]!.spot).toBeUndefined();

		const onDemand = adapters.createAccount(ctx, {
			adapter: 'fake-on-demand',
			name: 'On demand',
			credentials: good
		});
		await expect(
			adapters.provision(
				ctx,
				{ account: onDemand.id, name: 'nope', region: 'fake-1', offer: 'small', spot: true },
				'http://t.test'
			)
		).rejects.toThrow("Fake cloud doesn't make spot machines");
		expect(created).toHaveLength(2);
	});

	it('keeps the node when its machine cannot be destroyed', async () => {
		const { ctx, account } = setup();
		await provision(ctx, account.id);
		const joined = join(ctx.db, created[0]!.install.token, hello);
		fake.adapter.destroyNode = async () => {
			throw new AdapterError('The provider is down');
		};
		await expect(nodes.remove(ctx, joined.nodeId)).rejects.toThrow(
			"Couldn't destroy gpu-1's machine, so the node was kept. Fake lab: The provider is down"
		);
		expect(nodes.list(ctx).some((n) => n.id === joined.nodeId)).toBe(true);
	});

	it('cleans up the join token when the adapter fails, and cancels machines that never enroll', async () => {
		const { ctx, account } = setup();
		await expect(
			adapters.provision(
				ctx,
				{ account: account.id, name: 'big', region: 'fake-1', offer: 'huge' },
				'http://t.test'
			)
		).rejects.toThrow('Fake lab: No size huge in fake-1');
		expect(adapters.provisioning(ctx)).toEqual([]);
		// the name is free again
		const started = await provision(ctx, account.id, 'big');

		// an hour later the token is spent, but the machine is still there to destroy
		const later = new Date(Date.now() + 2 * 3600_000);
		expect(adapters.provisioning(ctx, later)[0]).toMatchObject({ name: 'big', expired: true });
		await adapters.cancelProvisioning(ctx, started.id);
		expect(fake.machines.size).toBe(0);
		expect(adapters.provisioning(ctx)).toEqual([]);
		await expect(adapters.cancelProvisioning(ctx, started.id)).rejects.toThrow('not found');
	});

	it('links a machine that enrolled before the adapter answered', async () => {
		const { ctx, account } = setup();
		const createNode = fake.adapter.createNode;
		fake.adapter.createNode = async (creds, spec) => {
			join(ctx.db, spec.install.token, hello);
			return createNode(creds, spec);
		};
		const started = await provision(ctx, account.id, 'quick');
		const node = ctx.db.select().from(nodeTable).where(eq(nodeTable.name, 'quick')).get()!;
		expect(node.providerNodeId).toBe(started.machine.id);
	});

	/** Provisions a machine whose provider answers only once `finish` is called. */
	async function halfMade(ctx: Ctx, account: string) {
		const createNode = fake.adapter.createNode;
		let finish = () => {};
		const held = new Promise<void>((resolve) => (finish = resolve));
		fake.adapter.createNode = async (creds, spec) => {
			const machine = await createNode(creds, spec);
			await held;
			return machine;
		};
		const provisioned = provision(ctx, account);
		provisioned.catch(() => {});
		await vi.waitFor(() => expect(fake.machines.size).toBe(1));
		return { provisioned, finish, id: adapters.provisioning(ctx)[0]!.id };
	}

	it('destroys a machine cancelled while the provider was still creating it', async () => {
		const { ctx, account } = setup();
		const { provisioned, finish, id } = await halfMade(ctx, account.id);
		expect(adapters.machineBeingCreated()).toBe('gpu-1');
		await adapters.cancelProvisioning(ctx, id);
		expect(adapters.provisioning(ctx)).toEqual([]);
		finish();
		await expect(provisioned).rejects.toThrow('gpu-1 was cancelled, and its machine destroyed');
		expect(fake.machines.size).toBe(0);
		expect(adapters.machineBeingCreated()).toBeNull();
	});

	it('says where a cancelled machine it could not destroy is', async () => {
		const { ctx, account } = setup();
		const { provisioned, finish, id } = await halfMade(ctx, account.id);
		await adapters.cancelProvisioning(ctx, id);
		fake.adapter.destroyNode = async () => {
			throw new AdapterError('The provider is down');
		};
		finish();
		await expect(provisioned).rejects.toThrow(/couldn't be destroyed.*Find leftovers/);
	});

	it('finds the machine by its name when a restart lost its ID', async () => {
		const { ctx, account } = setup();
		const started = await provision(ctx, account.id);
		await provision(ctx, account.id, 'gpu-2');
		ctx.db
			.update(joinToken)
			.set({ providerNodeId: null })
			.where(eq(joinToken.id, started.id))
			.run();
		await adapters.cancelProvisioning(ctx, started.id);
		expect([...fake.machines.values()].map((m) => m.name)).toEqual(['gpu-2']);
	});

	it('names nodes uniquely across enrolled nodes and pending machines', async () => {
		const { ctx, account } = setup();
		await provision(ctx, account.id, 'twin');
		await expect(provision(ctx, account.id, 'twin')).rejects.toThrow('already a node called twin');
		expect(fake.machines.size).toBe(1);
	});

	it('forgets an account with no nodes, and its tokens keep no link to it', async () => {
		const { ctx, account } = setup();
		const started = await provision(ctx, account.id);
		await adapters.cancelProvisioning(ctx, started.id);
		adapters.removeAccount(ctx, account.id);
		expect(
			ctx.db.select().from(adapterAccount).where(eq(adapterAccount.id, account.id)).get()
		).toBeUndefined();
	});
});

describe('edge nodes on machines an adapter created', () => {
	async function enrolled(ctx: Ctx, account: string) {
		await provision(ctx, account);
		const { nodeId } = join(ctx.db, created.at(-1)!.install.token, hello);
		const machine = [...fake.machines.keys()].at(-1)!;
		return { nodeId, machine };
	}
	const summary = (ctx: Ctx, id: string) => nodes.list(ctx).find((n) => n.id === id)!;

	it('opens TCP 80 and 443 when Edge goes on, and closes them when it goes off', async () => {
		const { ctx, account } = setup();
		const { nodeId, machine } = await enrolled(ctx, account.id);
		expect(summary(ctx, nodeId)).toMatchObject({ edge: false, edgePorts: 'managed' });

		expect(await nodes.update(ctx, nodeId, { edge: true })).toMatchObject({ edge: true });
		expect([...fake.edges]).toEqual([machine]);
		// asking again, or changing something else, leaves the ports alone
		await nodes.update(ctx, nodeId, { edge: true });
		await nodes.update(ctx, nodeId, { cordoned: true });
		expect(fake.edgeCalls).toEqual([{ id: machine, open: true }]);

		expect(await nodes.update(ctx, nodeId, { edge: false })).toMatchObject({ edge: false });
		expect(fake.edges.size).toBe(0);
		expect(fake.edgeCalls).toEqual([
			{ id: machine, open: true },
			{ id: machine, open: false }
		]);
	});

	it('changes nothing when the adapter can’t open or close the ports, and says why', async () => {
		const { ctx, account } = setup();
		const { nodeId } = await enrolled(ctx, account.id);
		const setEdge = fake.adapter.setEdge!;
		fake.adapter.setEdge = async () => {
			throw new AdapterError('The firewall is locked');
		};
		await expect(nodes.update(ctx, nodeId, { edge: true })).rejects.toThrow(
			"Couldn't open TCP 80 and 443 on gpu-1, so it isn't an edge node. Fake lab: The firewall is locked"
		);
		expect(summary(ctx, nodeId).edge).toBe(false);

		fake.adapter.setEdge = setEdge;
		await nodes.update(ctx, nodeId, { edge: true });
		fake.adapter.setEdge = async () => {
			throw new Error('timeout');
		};
		await expect(nodes.update(ctx, nodeId, { edge: false })).rejects.toThrow(
			"Couldn't close TCP 80 and 443 on gpu-1, so it's still an edge node. Fake lab: timeout"
		);
		expect(summary(ctx, nodeId).edge).toBe(true);
	});

	it('leaves the ports to the person on nodes enrolled by hand, or whose provider can’t', async () => {
		const { ctx } = setup();
		const byHand = nodes.createJoinToken(ctx, { name: 'home' }, 'http://t.test');
		const home = join(ctx.db, byHand.token, hello).nodeId;
		expect(summary(ctx, home).edgePorts).toBe('manual');
		expect((await nodes.update(ctx, home, { edge: true })).edge).toBe(true);

		const open = adapters.createAccount(ctx, {
			adapter: 'fake-open',
			name: 'Open lab',
			credentials: good
		});
		await provision(ctx, open.id, 'open-1');
		const { nodeId } = join(ctx.db, created.at(-1)!.install.token, hello);
		expect(summary(ctx, nodeId)).toMatchObject({
			edgePorts: 'manual',
			account: { name: 'Open lab' }
		});
		expect((await nodes.update(ctx, nodeId, { edge: true })).edge).toBe(true);
		expect(fake.edgeCalls).toEqual([]);
	});
});

describe('disks of machines an adapter created', () => {
	async function enrolled(ctx: Ctx, account: string, name = 'gpu-1') {
		await provision(ctx, account, name);
		const { nodeId } = join(ctx.db, created.at(-1)!.install.token, hello);
		const machine = [...fake.machines.keys()].at(-1)!;
		return { nodeId, machine };
	}
	const summary = (ctx: Ctx, id: string) => nodes.list(ctx).find((n) => n.id === id)!;
	/** A minute of the node's metrics, as its agent reported them. */
	const measured = (ctx: Ctx, nodeId: string, bucket: number, usedMb: number, totalMb: number) =>
		ctx.db
			.insert(nodeMetric)
			.values({
				step: 60,
				bucket,
				nodeId,
				samples: 1,
				cpuSum: 1,
				cpuMax: 1,
				memoryUsedSum: 1,
				memoryUsedMax: 1,
				memoryTotal: 4096,
				diskUsed: usedMb,
				diskTotal: totalMb
			})
			.run();

	it('grows a disk through the provider, which restarts the machine', async () => {
		const { ctx, account } = setup();
		const { nodeId, machine } = await enrolled(ctx, account.id);
		expect(summary(ctx, nodeId)).toMatchObject({ diskResize: 'managed', disk: null });
		await nodes.resizeDisk(ctx, nodeId, { sizeGb: 60 });
		expect(fake.diskCalls).toEqual([{ id: machine, sizeGb: 60 }]);
		expect(fake.disks.get(machine)).toBe(60);
	});

	it('says how full the disk is, from the newest minute of metrics', async () => {
		const { ctx, account } = setup();
		const { nodeId } = await enrolled(ctx, account.id);
		measured(ctx, nodeId, 1_000, 10_000, 19_000);
		measured(ctx, nodeId, 2_000, 17_251, 18_771);
		expect(summary(ctx, nodeId).disk).toEqual({ usedMb: 17_251, totalMb: 18_771 });
	});

	it('refuses a size no bigger than the disk, before asking the provider', async () => {
		const { ctx, account } = setup();
		const { nodeId } = await enrolled(ctx, account.id);
		measured(ctx, nodeId, 1_000, 17_251, 18_771);
		await expect(nodes.resizeDisk(ctx, nodeId, { sizeGb: 18 })).rejects.toMatchObject({
			code: 'validation_failed',
			message: "gpu-1's disk is about 19 GB already; choose a bigger size"
		});
		expect(fake.diskCalls).toEqual([]);
		// the provider has the last word on what the disk is now
		await nodes.resizeDisk(ctx, nodeId, { sizeGb: 50 });
		await expect(nodes.resizeDisk(ctx, nodeId, { sizeGb: 50 })).rejects.toThrow(
			"Fake lab: fake-1's disk is already 50 GB, and a disk can only grow"
		);
	});

	it('leaves the disk to the person on nodes enrolled by hand, or whose provider can’t', async () => {
		const { ctx } = setup();
		const byHand = nodes.createJoinToken(ctx, { name: 'home' }, 'http://t.test');
		const home = join(ctx.db, byHand.token, hello).nodeId;
		expect(summary(ctx, home).diskResize).toBe('manual');
		await expect(nodes.resizeDisk(ctx, home, { sizeGb: 100 })).rejects.toThrow(
			'home was enrolled by hand, so grow its disk where it runs, then restart it'
		);

		const open = adapters.createAccount(ctx, {
			adapter: 'fake-open',
			name: 'Open lab',
			credentials: good
		});
		const { nodeId } = await enrolled(ctx, open.id, 'open-1');
		expect(summary(ctx, nodeId).diskResize).toBe('manual');
		await expect(nodes.resizeDisk(ctx, nodeId, { sizeGb: 100 })).rejects.toThrow(
			"Tramline can't grow disks on Open lab yet. Grow open-1's disk with the provider, then restart it."
		);
		expect(fake.diskCalls).toEqual([]);
	});

	it('is for install admins only', async () => {
		const { ctx, account } = setup();
		const { nodeId } = await enrolled(ctx, account.id);
		const other = { ...ctx, userId: 'user_not_an_admin' };
		await expect(nodes.resizeDisk(other, nodeId, { sizeGb: 100 })).rejects.toMatchObject({
			code: 'forbidden'
		});
		expect(fake.diskCalls).toEqual([]);
	});
});

describe('public addresses of machines an adapter created', () => {
	const KEY = `${'A'.repeat(42)}=`;
	/** The hello of an agent enrolled with the address cloud-init found then. */
	const meshHello = (endpoint: string | null): AgentHello => ({
		...hello,
		mesh: { publicKey: KEY, endpoint }
	});
	const row = (ctx: Ctx, id: string) =>
		ctx.db.select().from(nodeTable).where(eq(nodeTable.id, id)).get()!;

	async function enrolled(ctx: Ctx, account: string) {
		await provision(ctx, account, 'web-1');
		const machine = [...fake.machines.values()].at(-1)!;
		const { nodeId } = join(
			ctx.db,
			created.at(-1)!.install.token,
			meshHello(`${machine.address}:51820`)
		);
		return { nodeId, machine };
	}

	it('follows a new address after a stop and start, though the agent still has the old one', async () => {
		const { ctx, account } = setup();
		const { nodeId, machine } = await enrolled(ctx, account.id);
		const first = `${machine.address}:51820`;
		await adapters.refreshPublicAddress(ctx, nodeId);
		expect(row(ctx, nodeId)).toMatchObject({ publicAddress: machine.address, meshEndpoint: first });

		// stopped and started: the provider gave it another address
		machine.address = '203.0.113.77';
		recordHello(ctx.db, nodeId, meshHello(first));
		await adapters.refreshPublicAddress(ctx, nodeId);
		expect(row(ctx, nodeId)).toMatchObject({
			publicAddress: '203.0.113.77',
			meshEndpoint: '203.0.113.77:51820'
		});
		// its agent's next hello still carries the old address, which doesn't win
		recordHello(ctx.db, nodeId, meshHello(first));
		expect(row(ctx, nodeId).meshEndpoint).toBe('203.0.113.77:51820');
	});

	it('keeps an endpoint an admin set, until they clear it', async () => {
		const { ctx, account } = setup();
		const { nodeId, machine } = await enrolled(ctx, account.id);
		await nodes.update(ctx, nodeId, { meshEndpoint: 'web-1.example.test:51820' });
		machine.address = '203.0.113.78';
		await adapters.refreshPublicAddress(ctx, nodeId);
		recordHello(ctx.db, nodeId, meshHello('198.51.100.1:51820'));
		expect(row(ctx, nodeId).meshEndpoint).toBe('web-1.example.test:51820');

		await nodes.update(ctx, nodeId, { meshEndpoint: null });
		expect(row(ctx, nodeId)).toMatchObject({
			meshEndpointPinned: false,
			meshEndpoint: '203.0.113.78:51820'
		});
	});

	it('leaves alone a node behind NAT, one enrolled by hand, and a machine that has gone', async () => {
		const { ctx, account } = setup();
		await provision(ctx, account.id, 'nat-1');
		const natMachine = [...fake.machines.values()].at(-1)!;
		const nat = join(ctx.db, created.at(-1)!.install.token, meshHello(null)).nodeId;
		await adapters.refreshPublicAddress(ctx, nat);
		// the mesh port may be closed: no endpoint is made up for it
		expect(row(ctx, nat)).toMatchObject({
			publicAddress: natMachine.address,
			meshEndpoint: null
		});

		const byHand = nodes.createJoinToken(ctx, { name: 'home' }, 'http://t.test');
		const home = join(ctx.db, byHand.token, meshHello('192.0.2.10:51820')).nodeId;
		await adapters.refreshPublicAddress(ctx, home);
		expect(row(ctx, home)).toMatchObject({
			publicAddress: null,
			meshEndpoint: '192.0.2.10:51820'
		});

		const { nodeId, machine } = await enrolled(ctx, account.id);
		fake.machines.delete(machine.id);
		await adapters.refreshPublicAddress(ctx, nodeId);
		expect(row(ctx, nodeId).meshEndpoint).toBe(`${machine.address}:51820`);
	});
});

describe('changing the size of machines an adapter created', () => {
	async function enrolled(ctx: Ctx, account: string, offer = 'small', name = 'app-1') {
		await adapters.provision(ctx, { account, name, region: 'fake-1', offer }, 'http://t.test');
		const { nodeId } = join(ctx.db, created.at(-1)!.install.token, { ...hello, gpus: [] });
		return nodeId;
	}
	const summary = (ctx: Ctx, id: string) => nodes.list(ctx).find((n) => n.id === id)!;
	const row = (ctx: Ctx, id: string) =>
		ctx.db.select().from(nodeTable).where(eq(nodeTable.id, id)).get()!;
	beforeEach(() => {
		fake = fakeAdapter({ onCreate: (spec) => created.push(spec), extraOffers: [MEDIUM] });
	});

	it('offers the sizes it can move to, then moves it and records its new size', async () => {
		const { ctx, account } = setup();
		const nodeId = await enrolled(ctx, account.id);
		expect(summary(ctx, nodeId)).toMatchObject({ resize: 'managed', machineAction: null });

		const options = await nodes.sizes(ctx, nodeId);
		expect(options).toMatchObject({ addressMayChange: true, shrink: true, growsDisk: false });
		expect(options.current?.id).toBe('small');
		const refused = Object.fromEntries(options.sizes.map((o) => [o.id, o.refused]));
		expect(refused.medium).toBeNull();
		expect(refused.small).toContain('is this size now');
		expect(refused.gpu).toContain('GPU sizes');

		const asked = await nodes.resize(ctx, nodeId, { offer: 'medium' });
		expect(asked.machineAction).toMatchObject({
			kind: 'resize',
			state: 'working',
			offer: 'medium'
		});
		await expect(nodes.resize(ctx, nodeId, { offer: 'medium' })).rejects.toThrow(
			'app-1 is already changing size'
		);
		await expect(nodes.restart(ctx, nodeId)).rejects.toThrow('already changing size');
		await nodes.machineActionsSettled();
		expect(fake.resizeCalls).toEqual([{ id: [...fake.machines.keys()].at(-1), offer: 'medium' }]);
		expect(row(ctx, nodeId).offer).toBe('medium');
		expect(summary(ctx, nodeId).machineAction).toMatchObject({ state: 'waiting', offer: 'medium' });

		recordHello(ctx.db, nodeId, { ...hello, gpus: [] });
		expect(summary(ctx, nodeId).machineAction).toBeNull();
		// and back down again: this provider can shrink
		await nodes.resize(ctx, nodeId, { offer: 'small' });
		await nodes.machineActionsSettled();
		expect(row(ctx, nodeId).offer).toBe('small');
	});

	it('notices a machine that came back before the provider said it was done', async () => {
		const { ctx, account } = setup();
		const nodeId = await enrolled(ctx, account.id);
		recordHello(ctx.db, nodeId, { ...hello, cpus: 2, memoryMb: 2048 });
		const before = row(ctx, nodeId).capacity!;
		const bigger = { ...hello, cpus: before.cpus * 2, memoryMb: before.memoryMb * 2 };

		await nodes.resize(ctx, nodeId, { offer: 'medium' });
		recordHello(ctx.db, nodeId, bigger);
		// not believed yet: the provider hasn't said the resize worked
		expect(row(ctx, nodeId).capacity).toEqual(before);
		await nodes.machineActionsSettled();
		expect(row(ctx, nodeId)).toMatchObject({
			machineAction: null,
			unconfirmed: null,
			capacity: { cpus: bigger.cpus, memoryMb: bigger.memoryMb },
			info: { cpus: bigger.cpus, memoryMb: bigger.memoryMb }
		});

		// its agent only restarting before the machine went down says nothing yet
		await nodes.resize(ctx, nodeId, { offer: 'small' });
		recordHello(ctx.db, nodeId, bigger);
		await nodes.machineActionsSettled();
		expect(summary(ctx, nodeId).machineAction).toMatchObject({ state: 'waiting' });
		recordHello(ctx.db, nodeId, bigger);

		await nodes.restart(ctx, nodeId);
		recordHello(ctx.db, nodeId, bigger);
		await nodes.machineActionsSettled();
		expect(summary(ctx, nodeId).machineAction).toBeNull();
	});

	it("refuses sizes it can't move to, before the provider is asked", async () => {
		const { ctx, account } = setup();
		const nodeId = await enrolled(ctx, account.id);
		await expect(nodes.resize(ctx, nodeId, { offer: 'huge' })).rejects.toMatchObject({
			code: 'validation_failed',
			message: expect.stringContaining('There is no size huge')
		});
		await expect(nodes.resize(ctx, nodeId, { offer: 'gpu' })).rejects.toThrow('GPU sizes');
		await expect(nodes.resize(ctx, nodeId, { offer: 'small' })).rejects.toThrow('this size now');
		await expect(
			nodes.resize({ ...ctx, token: { id: 't' } } as never, nodeId, { offer: 'medium' })
		).rejects.toMatchObject({ code: 'forbidden' });
		expect(fake.resizeCalls).toEqual([]);
	});

	it('only grows a machine where its provider only grows them', async () => {
		const ctx = grantInstallAdmin(seedCtx());
		const account = adapters.createAccount(ctx, {
			adapter: 'fake-grow',
			name: 'Grow lab',
			credentials: good
		});
		const nodeId = await enrolled(ctx, account.id, 'medium');
		const options = await nodes.sizes(ctx, nodeId);
		expect(options.sizes.find((o) => o.id === 'small')!.refused).toBe(
			'Grow lab only moves machines to bigger sizes'
		);
		await expect(nodes.resize(ctx, nodeId, { offer: 'small' })).rejects.toThrow(
			'only moves machines to bigger sizes'
		);
	});

	it("says what to do instead where Tramline can't resize", async () => {
		const ctx = grantInstallAdmin(seedCtx());
		const open = adapters.createAccount(ctx, {
			adapter: 'fake-open',
			name: 'Open lab',
			credentials: good
		});
		const plain = await enrolled(ctx, open.id, 'small', 'plain-1');
		expect(summary(ctx, plain).resize).toBe('replace');
		await expect(nodes.resize(ctx, plain, { offer: 'medium' })).rejects.toThrow(
			"Tramline can't change the size of machines on Open lab. Add a node of the size you want"
		);

		const account = adapters.createAccount(ctx, {
			adapter: 'fake',
			name: 'Fake lab',
			credentials: good
		});
		const gpu = await enrolled(ctx, account.id, 'gpu', 'gpu-9');
		expect(summary(ctx, gpu).resize).toBe('replace');
		await expect(nodes.sizes(ctx, gpu)).rejects.toThrow('gpu-9 has a GPU');

		const spot = await enrolled(ctx, account.id, 'small', 'spot-1');
		ctx.db.update(nodeTable).set({ spot: true }).where(eq(nodeTable.id, spot)).run();
		await expect(nodes.resize(ctx, spot, { offer: 'medium' })).rejects.toThrow(
			'spot-1 is a spot machine'
		);
		expect(fake.resizeCalls).toEqual([]);
	});

	it('says when the provider fails, and leaves the size as it was', async () => {
		const { ctx, account } = setup();
		const again = await enrolled(ctx, account.id, 'small', 'app-2');
		const real = fake.adapter.resize!;
		fake.adapter.resize = async () => {
			throw new AdapterError('The size is sold out');
		};
		try {
			await nodes.resize(ctx, again, { offer: 'medium' });
			await nodes.machineActionsSettled();
		} finally {
			fake.adapter.resize = real;
		}
		expect(summary(ctx, again).machineAction).toMatchObject({
			kind: 'resize',
			state: 'failed',
			error: expect.stringContaining('The size is sold out')
		});
		expect(row(ctx, again).offer).toBe('small');
	});
});

describe('restarting machines an adapter created', () => {
	async function enrolled(ctx: Ctx, account: string, name = 'gpu-1') {
		await provision(ctx, account, name);
		const { nodeId } = join(ctx.db, created.at(-1)!.install.token, hello);
		const machine = [...fake.machines.keys()].at(-1)!;
		return { nodeId, machine };
	}
	const summary = (ctx: Ctx, id: string) => nodes.list(ctx).find((n) => n.id === id)!;
	const quiet = (ctx: Ctx, id: string, ms: number) =>
		ctx.db
			.update(nodeTable)
			.set({ lastSeenAt: new Date(Date.now() - ms) })
			.where(eq(nodeTable.id, id))
			.run();
	const shift = (ctx: Ctx, id: string, ms: number) => {
		const row = ctx.db.select().from(nodeTable).where(eq(nodeTable.id, id)).get()!;
		const back = (iso: string | null) => iso && new Date(Date.parse(iso) - ms).toISOString();
		ctx.db
			.update(nodeTable)
			.set({
				machineAction: {
					...row.machineAction!,
					requestedAt: back(row.machineAction!.requestedAt)!,
					sentAt: back(row.machineAction!.sentAt)
				}
			})
			.where(eq(nodeTable.id, id))
			.run();
	};

	it('restarts through the provider, and shows it restarting until the agent is back', async () => {
		const { ctx, account } = setup();
		const { nodeId, machine } = await enrolled(ctx, account.id);
		expect(summary(ctx, nodeId)).toMatchObject({ restart: 'managed', machineAction: null });

		const asked = await nodes.restart(ctx, nodeId);
		expect(asked.machineAction).toMatchObject({ kind: 'restart', state: 'working' });
		await nodes.machineActionsSettled();
		expect(fake.restartCalls).toEqual([machine]);
		expect(summary(ctx, nodeId).machineAction).toMatchObject({ state: 'waiting', error: null });

		// one at a time
		await expect(nodes.restart(ctx, nodeId)).rejects.toThrow('gpu-1 is already restarting');

		// quiet while it reboots: no offline alert, which a node that doesn't come back still gets
		quiet(ctx, nodeId, 5 * 60_000);
		expect(evaluateAlerts(ctx.db).opened.filter((a) => a.kind === 'node_offline')).toEqual([]);

		recordHello(ctx.db, nodeId, hello);
		expect(summary(ctx, nodeId).machineAction).toBeNull();
		expect(fake.restartCalls).toHaveLength(1);
	});

	it('says when the provider refuses, and lets it be asked again', async () => {
		const { ctx, account } = setup();
		const { nodeId, machine } = await enrolled(ctx, account.id);
		fake.machines.delete(machine);
		await nodes.restart(ctx, nodeId);
		await nodes.machineActionsSettled();
		expect(summary(ctx, nodeId).machineAction).toMatchObject({
			state: 'failed',
			error: `Fake lab: There is no machine ${machine}`
		});
	});

	it("gives up on a machine that doesn't come back, or a restart Tramline lost track of", async () => {
		const { ctx, account } = setup();
		const { nodeId } = await enrolled(ctx, account.id);
		await nodes.restart(ctx, nodeId);
		await nodes.machineActionsSettled();
		shift(ctx, nodeId, MACHINE_BACK_MS + 60_000);
		quiet(ctx, nodeId, MACHINE_BACK_MS + 60_000);
		expect(summary(ctx, nodeId).machineAction).toMatchObject({
			state: 'failed',
			error:
				"gpu-1 hasn't come back 16 minutes after its restart. Check the machine with its provider."
		});
		expect(evaluateAlerts(ctx.db).opened.some((a) => a.kind === 'node_offline')).toBe(true);
		// and it can be restarted again
		await nodes.restart(ctx, nodeId);
		await nodes.machineActionsSettled();
		expect(fake.restartCalls).toHaveLength(2);

		ctx.db
			.update(nodeTable)
			.set({
				machineAction: {
					kind: 'restart',
					state: 'working',
					error: null,
					requestedBy: ctx.userId,
					requestedAt: new Date(Date.now() - MACHINE_WORKING_MS).toISOString(),
					sentAt: null
				}
			})
			.where(eq(nodeTable.id, nodeId))
			.run();
		expect(summary(ctx, nodeId).machineAction).toMatchObject({
			state: 'failed',
			error: "Tramline lost track of gpu-1's restart. Check the machine with its provider."
		});
	});

	it('leaves the restart to the person on nodes enrolled by hand, or whose provider can’t', async () => {
		const { ctx } = setup();
		const byHand = nodes.createJoinToken(ctx, { name: 'home' }, 'http://t.test');
		const home = join(ctx.db, byHand.token, hello).nodeId;
		expect(summary(ctx, home).restart).toBe('manual');
		await expect(nodes.restart(ctx, home)).rejects.toThrow(
			'home was enrolled by hand, so restart it where it runs'
		);

		const open = adapters.createAccount(ctx, {
			adapter: 'fake-open',
			name: 'Open lab',
			credentials: good
		});
		const { nodeId } = await enrolled(ctx, open.id, 'open-1');
		expect(summary(ctx, nodeId).restart).toBe('manual');
		await expect(nodes.restart(ctx, nodeId)).rejects.toThrow(
			"Tramline can't restart machines on Open lab. Restart open-1 with the provider."
		);
		expect(summary(ctx, nodeId).machineAction).toBeNull();
	});

	it('is for install admins only', async () => {
		const { ctx, account } = setup();
		const { nodeId } = await enrolled(ctx, account.id);
		const other = { ...ctx, userId: 'user_not_an_admin' };
		await expect(nodes.restart(other, nodeId)).rejects.toMatchObject({ code: 'forbidden' });
		await expect(
			nodes.restart({ ...ctx, token: { id: 't' } } as never, nodeId)
		).rejects.toMatchObject({ code: 'forbidden' });
		expect(fake.restartCalls).toEqual([]);
	});
});
