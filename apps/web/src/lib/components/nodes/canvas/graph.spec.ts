import type {
	AdapterAccount,
	AdapterInfo,
	NodePool,
	NodeSummary,
	ProvisioningNode,
	PublicAccess
} from '@tramline/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	buildNodesGraph,
	CONTROL_PLANE_ID,
	GHOST_PROVIDER_ID,
	GHOST_TUNNEL_ID,
	guideNodeId,
	guidePosition,
	isPublicEnvUrl,
	isTunnelGateActive,
	loadSavedPositions,
	loadViewMode,
	machineNodeId,
	nodeIdFromSelection,
	poolNodeId,
	providerNodeId,
	provisioningNodeId,
	savePositions,
	saveViewMode,
	selectionFromNodeId,
	TUNNEL_ID,
	type NodesGraphInput
} from './graph';

const now = '2026-12-01T00:00:00.000Z';

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
	return {
		id: 'node_1',
		name: 'worker-1',
		status: 'online',
		error: null,
		lastSeenAt: now,
		hostname: 'worker-1',
		dockerVersion: '27.0.0',
		features: ['tunnel', 'tunnel-routes', 'self-update', 'files'],
		agent: { version: '0.1.0', image: null, canUpdate: true, update: null },
		adapter: 'manual',
		account: null,
		pool: null,
		spot: false,
		reclaimedAt: null,
		cpus: 4,
		memoryMb: 8192,
		gpus: [],
		gpuRuntime: false,
		containment: null,
		sshWatch: null,
		allocatedGpus: 0,
		allocatedMemoryMb: 1024,
		allocatedCpus: 1,
		deployments: 2,
		cost: { monthly: null, source: null, spent: 0 },
		cordoned: false,
		registry: false,
		builds: 'any',
		draining: false,
		edge: false,
		edgePorts: 'manual',
		publicPorts: { by: 'manual', open: [], error: null },
		disk: null,
		diskResize: 'manual',
		restart: 'manual',
		resize: 'manual',
		machineAction: null,
		unconfirmed: null,
		mesh: null,
		createdAt: now,
		...overrides
	};
}

function makeAdapter(id: string, name: string): AdapterInfo {
	return {
		id,
		name,
		icon: 'cloud',
		description: `${name} adapter`,
		capabilities: {
			spot: false,
			arch: ['amd64'],
			autoProvision: true,
			gpus: false,
			inventory: true,
			edgePorts: true
		},
		fields: []
	};
}

function makeAccount(id: string, adapter: string, name: string): AdapterAccount {
	return { id, adapter, name, credentials: {}, nodes: 0, createdAt: now };
}

function makePool(id: string, account: AdapterAccount, name = 'web'): NodePool {
	const size = { id: 'cx22', name: 'CX22', vcpus: 2, memoryMb: 4096, gpu: null, hourly: 0.01 };
	return {
		id,
		name,
		account: { id: account.id, name: account.name, adapter: account.adapter },
		region: 'eu-central',
		offer: size,
		sizes: [size],
		spot: false,
		builds: 'any',
		environment: null,
		orphaned: false,
		minNodes: 0,
		maxNodes: 3,
		idleMinutes: 15,
		monthlyCap: null,
		removing: false,
		error: null,
		errorAt: null,
		activity: null,
		activityAt: null,
		nodes: [],
		provisioning: 0,
		monthly: { now: 7.3, max: 21.9 },
		createdAt: now
	};
}

function baseInput(overrides: Partial<NodesGraphInput> = {}): NodesGraphInput {
	return {
		nodes: [],
		adapters: [makeAdapter('proxmox', 'Proxmox VE'), makeAdapter('hetzner', 'Hetzner Cloud')],
		accounts: [],
		provisioning: [],
		pools: [],
		access: { agentUrl: null, source: 'browser', tunnel: null },
		alerts: [],
		adminCount: 1,
		canManage: true,
		origin: 'http://localhost:3000',
		selectedId: null,
		tunnelGateBypassed: false,
		...overrides
	};
}

describe('isPublicEnvUrl & isTunnelGateActive', () => {
	it('treats browser and local env URLs as needing a tunnel unless bypassed', () => {
		const browser: PublicAccess = { agentUrl: null, source: 'browser', tunnel: null };
		const localhostEnv: PublicAccess = {
			agentUrl: 'http://localhost:4173',
			source: 'env',
			tunnel: null
		};
		const lanEnv: PublicAccess = {
			agentUrl: 'https://192.168.1.20:3000',
			source: 'env',
			tunnel: null
		};
		expect(isPublicEnvUrl(browser)).toBe(false);
		expect(isPublicEnvUrl(localhostEnv)).toBe(false);
		expect(isPublicEnvUrl(lanEnv)).toBe(false);
		expect(isTunnelGateActive(browser, false)).toBe(true);
		expect(isTunnelGateActive(localhostEnv, false)).toBe(true);
		expect(isTunnelGateActive(browser, true)).toBe(false);
	});

	it('unlocks immediately for public HTTPS env URLs and configured tunnels', () => {
		const publicEnv: PublicAccess = {
			agentUrl: 'https://tramline.example.com',
			source: 'env',
			tunnel: null
		};
		const withTunnel: PublicAccess = {
			agentUrl: 'https://tramline.example.com',
			source: 'tunnel',
			tunnel: {
				provider: 'cloudflare',
				hostname: 'tramline.example.com',
				zoneName: 'example.com',
				originUrl: 'http://localhost:3000',
				nodeId: 'node_local',
				nodeName: 'local',
				status: 'healthy',
				connectorProblem: null,
				createdAt: now
			}
		};
		expect(isPublicEnvUrl(publicEnv)).toBe(true);
		expect(isTunnelGateActive(publicEnv, false)).toBe(false);
		expect(isTunnelGateActive(withTunnel, false)).toBe(false);
		expect(isTunnelGateActive(null, false)).toBe(false);
	});
});

describe('buildNodesGraph', () => {
	it('folds local into the control plane and shows the tunnel ghost on fresh installs', () => {
		const local = makeNode({ id: 'node_local', name: 'local' });
		const graph = buildNodesGraph(baseInput({ nodes: [local] }));

		expect(graph.nodes.map((n) => n.id)).toEqual([CONTROL_PLANE_ID, GHOST_TUNNEL_ID]);
		const cp = graph.nodes[0]!;
		expect(cp.type).toBe('controlPlane');
		if (cp.type === 'controlPlane') {
			expect(cp.data.localNode?.id).toBe('node_local');
		}
		expect(graph.edges).toHaveLength(1);
		expect(graph.edges[0]?.source).toBe(CONTROL_PLANE_ID);
		expect(graph.edges[0]?.target).toBe(GHOST_TUNNEL_ID);
	});

	it('omits onboarding ghosts for non-admin viewers', () => {
		const local = makeNode({ id: 'node_local', name: 'local' });
		const graph = buildNodesGraph(baseInput({ nodes: [local], canManage: false, access: null }));
		expect(graph.nodes.map((n) => n.id)).toEqual([CONTROL_PLANE_ID]);
		expect(graph.edges).toEqual([]);
	});

	it('links control plane to tunnel and shows the add-provider ghost once tunnel exists', () => {
		const graph = buildNodesGraph(
			baseInput({
				access: {
					agentUrl: 'https://tl.example.com',
					source: 'tunnel',
					tunnel: {
						provider: 'cloudflare',
						hostname: 'tl.example.com',
						zoneName: 'example.com',
						originUrl: 'http://localhost:3000',
						nodeId: 'node_local',
						nodeName: 'local',
						status: 'healthy',
						connectorProblem: null,
						createdAt: now
					}
				}
			})
		);

		expect(graph.nodes.map((n) => n.id)).toEqual([CONTROL_PLANE_ID, TUNNEL_ID, GHOST_PROVIDER_ID]);
		const cpToTunnel = graph.edges.find(
			(e) => e.source === CONTROL_PLANE_ID && e.target === TUNNEL_ID
		);
		expect(cpToTunnel?.class).toContain('tramline-edge-healthy');
		expect(graph.edges.some((e) => e.source === TUNNEL_ID && e.target === GHOST_PROVIDER_ID)).toBe(
			true
		);
	});

	it('places provider groups strictly before their nested pools, machines, and provisioning nodes', () => {
		const proxmox = makeAccount('acct_1', 'proxmox', 'Home lab');
		const hetzner = makeAccount('acct_2', 'hetzner', 'EU Prod');
		const pool = makePool('pool_1', hetzner, 'web');

		const vm1 = makeNode({
			id: 'node_vm1',
			name: 'vm-1',
			adapter: 'proxmox',
			account: { id: proxmox.id, name: proxmox.name }
		});
		const hz1 = makeNode({
			id: 'node_hz1',
			name: 'hz-1',
			adapter: 'hetzner',
			account: { id: hetzner.id, name: hetzner.name },
			pool: { id: pool.id, name: pool.name }
		});
		const manual = makeNode({ id: 'node_man', name: 'spare-box' });
		const pending: ProvisioningNode = {
			id: 'jt_1',
			name: 'vm-2',
			account: { id: proxmox.id, name: proxmox.name, adapter: 'proxmox' },
			machine: '101',
			region: 'pve1',
			offer: 'small',
			expiresAt: now,
			expired: false,
			createdAt: now
		};

		const graph = buildNodesGraph(
			baseInput({
				accounts: [proxmox, hetzner],
				pools: [pool],
				nodes: [vm1, hz1, manual],
				provisioning: [pending],
				access: {
					agentUrl: 'https://tl.example.com',
					source: 'tunnel',
					tunnel: {
						provider: 'cloudflare',
						hostname: 'tl.example.com',
						zoneName: 'example.com',
						originUrl: 'http://localhost:3000',
						nodeId: null,
						nodeName: null,
						status: 'degraded',
						connectorProblem: null,
						createdAt: now
					}
				}
			})
		);

		const indexOf = (id: string) => graph.nodes.findIndex((n) => n.id === id);

		// Parent-before-child invariant for xyflow subflows
		expect(indexOf(providerNodeId(proxmox.id))).toBeLessThan(indexOf(machineNodeId(vm1.id)));
		expect(indexOf(providerNodeId(proxmox.id))).toBeLessThan(
			indexOf(provisioningNodeId(pending.id))
		);
		expect(indexOf(providerNodeId(hetzner.id))).toBeLessThan(indexOf(poolNodeId(pool.id)));
		expect(indexOf(providerNodeId(hetzner.id))).toBeLessThan(indexOf(machineNodeId(hz1.id)));

		// Nested children carry parentId and extent: 'parent'
		const vmNode = graph.nodes[indexOf(machineNodeId(vm1.id))]!;
		expect(vmNode.parentId).toBe(providerNodeId(proxmox.id));
		expect(vmNode.extent).toBe('parent');

		// Manual machine stays top-level without a parentId
		const manualNode = graph.nodes[indexOf(machineNodeId(manual.id))]!;
		expect(manualNode.parentId).toBeUndefined();

		// Edges: tunnel -> each provider group, tunnel -> manual machine, pool -> pool machine
		expect(
			graph.edges.some((e) => e.source === TUNNEL_ID && e.target === providerNodeId(proxmox.id))
		).toBe(true);
		expect(
			graph.edges.some((e) => e.source === TUNNEL_ID && e.target === providerNodeId(hetzner.id))
		).toBe(true);
		expect(
			graph.edges.some((e) => e.source === TUNNEL_ID && e.target === machineNodeId(manual.id))
		).toBe(true);
		expect(
			graph.edges.some(
				(e) => e.source === poolNodeId(pool.id) && e.target === machineNodeId(hz1.id)
			)
		).toBe(true);
	});

	it('applies saved positions and clamps child positions inside parent group bounds', () => {
		const proxmox = makeAccount('acct_1', 'proxmox', 'Home lab');
		const vm1 = makeNode({
			id: 'node_vm1',
			name: 'vm-1',
			adapter: 'proxmox',
			account: { id: proxmox.id, name: proxmox.name }
		});
		const graph = buildNodesGraph(
			baseInput({
				accounts: [proxmox],
				nodes: [vm1],
				savedPositions: {
					[CONTROL_PLANE_ID]: { x: 42, y: 84 },
					[machineNodeId(vm1.id)]: { x: -500, y: -500 },
					stale_id: { x: 999, y: 999 }
				}
			})
		);

		const cp = graph.nodes.find((n) => n.id === CONTROL_PLANE_ID)!;
		expect(cp.position).toEqual({ x: 42, y: 84 });

		const vm = graph.nodes.find((n) => n.id === machineNodeId(vm1.id))!;
		expect(vm.position.x).toBeGreaterThanOrEqual(18);
		expect(vm.position.y).toBeGreaterThanOrEqual(60);
	});

	it('round-trips node IDs and selections', () => {
		const ids = [
			CONTROL_PLANE_ID,
			TUNNEL_ID,
			providerNodeId('acct_1'),
			poolNodeId('pool_1'),
			machineNodeId('node_1'),
			provisioningNodeId('jt_1')
		];
		for (const id of ids) {
			expect(nodeIdFromSelection(selectionFromNodeId(id))).toBe(id);
		}
		expect(selectionFromNodeId(GHOST_TUNNEL_ID)).toBeNull();
	});
});

describe('saved positions and view mode', () => {
	/** A storage like the browser's, kept in a map; `broken` makes every call throw. */
	function fakeStorage(broken = false) {
		const items = new Map<string, string>();
		const guard = () => {
			if (broken) throw new Error('QuotaExceededError');
		};
		return {
			items,
			getItem: (key: string) => (guard(), items.get(key) ?? null),
			setItem: (key: string, value: string) => (guard(), void items.set(key, value)),
			removeItem: (key: string) => (guard(), void items.delete(key))
		};
	}
	afterEach(() => vi.unstubAllGlobals());

	it('keeps nothing where there is no storage (on the server)', () => {
		expect(loadSavedPositions()).toEqual({});
		expect(loadViewMode()).toBe('canvas');
		savePositions({ cp: { x: 1, y: 2 } });
		saveViewMode('list');
	});

	it('round-trips positions and the view mode, and forgets positions when there are none', () => {
		const storage = fakeStorage();
		vi.stubGlobal('localStorage', storage);
		expect(loadSavedPositions()).toEqual({});
		savePositions({ cp: { x: 10, y: 20 }, 'node:a': { x: -5, y: 0 } });
		expect(loadSavedPositions()).toEqual({ cp: { x: 10, y: 20 }, 'node:a': { x: -5, y: 0 } });
		savePositions({});
		expect(storage.items.size).toBe(0);

		expect(loadViewMode()).toBe('canvas');
		saveViewMode('list');
		expect(loadViewMode()).toBe('list');
	});

	it('drops what was saved badly, and never throws', () => {
		const storage = fakeStorage();
		vi.stubGlobal('localStorage', storage);
		const key = [...(savePositions({ cp: { x: 1, y: 1 } }), storage.items.keys())][0]!;
		// as stored text: JSON can't hold Infinity, but 1e999 parses to it
		storage.items.set(
			key,
			'{"cp":{"x":1,"y":2},"bad":{"x":"a","y":1},"inf":{"x":1e999,"y":0},"nul":null}'
		);
		expect(loadSavedPositions()).toEqual({ cp: { x: 1, y: 2 } });
		storage.items.set(key, '"just a string"');
		expect(loadSavedPositions()).toEqual({});
		storage.items.set(key, '{not json');
		expect(loadSavedPositions()).toEqual({});

		vi.stubGlobal('localStorage', fakeStorage(true));
		expect(loadSavedPositions()).toEqual({});
		expect(loadViewMode()).toBe('canvas');
		expect(() => savePositions({ cp: { x: 1, y: 1 } })).not.toThrow();
		expect(() => savePositions({})).not.toThrow();
		expect(() => saveViewMode('list')).not.toThrow();
	});
});

describe('guides on the canvas', () => {
	it('go in a row left of the control plane, wherever that was moved to', () => {
		const [first, second] = [guidePosition(0, {}), guidePosition(1, {})];
		expect(first.x).toBeLessThanOrEqual(-320);
		expect(first.x - second.x).toBeGreaterThan(320);
		expect(second.y).toBe(first.y);
		expect(guidePosition(0, { [CONTROL_PLANE_ID]: { x: 100, y: 50 } })).toEqual({
			x: first.x + 100,
			y: 50
		});
	});

	it('open nothing when clicked', () => {
		expect(selectionFromNodeId(guideNodeId('gde_1'))).toBeNull();
	});
});
