import type {
	AdapterAccount,
	AdapterInfo,
	Alert,
	NodePool,
	NodeSummary,
	Position,
	ProvisioningNode,
	PublicAccess,
	PublicTunnel
} from '@tramline/contracts';
import type { Edge, Node } from '@xyflow/svelte';

export interface ControlPlaneNodeData extends Record<string, unknown> {
	localNode: NodeSummary | null;
	access: PublicAccess | null;
	canManage: boolean;
	adminCount: number;
	alertCount: number;
	origin: string;
}

export interface TunnelNodeData extends Record<string, unknown> {
	tunnel: PublicTunnel;
	canManage: boolean;
}

export interface ProviderGroupNodeData extends Record<string, unknown> {
	account: AdapterAccount;
	adapter: AdapterInfo | null;
	nodeCount: number;
	poolCount: number;
	provisioningCount: number;
	canManage: boolean;
}

export interface PoolNodeData extends Record<string, unknown> {
	pool: NodePool;
	canManage: boolean;
}

export interface MachineNodeData extends Record<string, unknown> {
	node: NodeSummary;
	adapterName: string | null;
	alerts: Alert[];
	canManage: boolean;
}

export interface ProvisioningNodeData extends Record<string, unknown> {
	pending: ProvisioningNode;
	canManage: boolean;
}

export interface GhostNodeData extends Record<string, unknown> {
	kind: 'setup-tunnel' | 'add-provider';
}

export type ControlPlaneFlowNode = Node<ControlPlaneNodeData, 'controlPlane'>;
export type TunnelFlowNode = Node<TunnelNodeData, 'tunnel'>;
export type ProviderGroupFlowNode = Node<ProviderGroupNodeData, 'providerGroup'>;
export type PoolFlowNode = Node<PoolNodeData, 'pool'>;
export type MachineFlowNode = Node<MachineNodeData, 'machine'>;
export type ProvisioningFlowNode = Node<ProvisioningNodeData, 'provisioning'>;
export type GhostFlowNode = Node<GhostNodeData, 'ghost'>;

export type InfraFlowNode =
	| ControlPlaneFlowNode
	| TunnelFlowNode
	| ProviderGroupFlowNode
	| PoolFlowNode
	| MachineFlowNode
	| ProvisioningFlowNode
	| GhostFlowNode;

export type Selection =
	| { kind: 'controlPlane' }
	| { kind: 'tunnel' }
	| { kind: 'provider'; id: string }
	| { kind: 'pool'; id: string }
	| { kind: 'machine'; id: string }
	| { kind: 'provisioning'; id: string };

export const CONTROL_PLANE_ID = 'cp';
export const TUNNEL_ID = 'tunnel';
export const GHOST_TUNNEL_ID = 'ghost:setup-tunnel';
export const GHOST_PROVIDER_ID = 'ghost:add-provider';

export const providerNodeId = (accountId: string) => `acct:${accountId}`;
export const poolNodeId = (poolId: string) => `pool:${poolId}`;
export const machineNodeId = (nodeId: string) => `node:${nodeId}`;
export const provisioningNodeId = (pendingId: string) => `prov:${pendingId}`;

/** A step-by-step guide on the canvas. It isn't part of the graph: nothing connects to it. */
export const guideNodeId = (guideId: string) => `guide:${guideId}`;

/** Where the nth guide goes until someone moves it: in a row, left of the control plane. */
export function guidePosition(index: number, savedPositions: Record<string, Position>): Position {
	const start = savedPositions[CONTROL_PLANE_ID] ?? { x: 0, y: -LAYOUT.CP_H / 2 };
	return { x: start.x - (index + 1) * (LAYOUT.GUIDE_W + LAYOUT.GUIDE_GAP), y: start.y };
}

export function selectionFromNodeId(nodeId: string): Selection | null {
	if (nodeId === CONTROL_PLANE_ID) return { kind: 'controlPlane' };
	if (nodeId === TUNNEL_ID) return { kind: 'tunnel' };
	if (nodeId.startsWith('acct:')) return { kind: 'provider', id: nodeId.slice(5) };
	if (nodeId.startsWith('pool:')) return { kind: 'pool', id: nodeId.slice(5) };
	if (nodeId.startsWith('node:')) return { kind: 'machine', id: nodeId.slice(5) };
	if (nodeId.startsWith('prov:')) return { kind: 'provisioning', id: nodeId.slice(5) };
	return null;
}

export function nodeIdFromSelection(selection: Selection | null): string | null {
	if (!selection) return null;
	switch (selection.kind) {
		case 'controlPlane':
			return CONTROL_PLANE_ID;
		case 'tunnel':
			return TUNNEL_ID;
		case 'provider':
			return providerNodeId(selection.id);
		case 'pool':
			return poolNodeId(selection.id);
		case 'machine':
			return machineNodeId(selection.id);
		case 'provisioning':
			return provisioningNodeId(selection.id);
	}
}

const PRIVATE_IPV4 =
	/^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0$)/;

/** True when `TRAMLINE_AGENT_URL` or `TRAMLINE_URL` already exposes a public HTTPS endpoint. */
export function isPublicEnvUrl(access: PublicAccess | null): boolean {
	if (!access || access.source !== 'env' || !access.agentUrl) return false;
	try {
		const { protocol, hostname } = new URL(access.agentUrl);
		if (protocol !== 'https:') return false;
		if (
			hostname === 'localhost' ||
			hostname === '[::1]' ||
			hostname.endsWith('.localhost') ||
			hostname.endsWith('.local') ||
			PRIVATE_IPV4.test(hostname)
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * True on fresh installs where no Cloudflare tunnel or public HTTPS env URL exists yet,
 * guiding the user to configure the Public Access Tunnel first (unless bypassed for LAN/direct use).
 */
export function isTunnelGateActive(access: PublicAccess | null, bypassed: boolean): boolean {
	if (bypassed || !access) return false;
	if (access.tunnel) return false;
	if (isPublicEnvUrl(access)) return false;
	return true;
}

/** Layout dimensions (in flow canvas pixels). */
export const LAYOUT = {
	CARD_W: 264,
	GUIDE_W: 320,
	GUIDE_GAP: 60,
	CP_H: 118,
	TUNNEL_H: 118,
	MACHINE_H: 136,
	POOL_H: 108,
	PROV_H: 104,
	GHOST_H: 108,
	COL_GAP: 356,
	ROW_GAP: 28,
	GROUP_HEADER_H: 60,
	GROUP_PAD: 18,
	GROUP_ITEM_GAP: 16,
	GROUP_COL_GAP: 44,
	GROUP_EMPTY_W: 316,
	GROUP_EMPTY_H: 168
} as const;

export interface NodesGraphInput {
	nodes: NodeSummary[];
	adapters: AdapterInfo[];
	accounts: AdapterAccount[];
	provisioning: ProvisioningNode[];
	pools: NodePool[];
	access: PublicAccess | null;
	alerts: Alert[];
	adminCount: number;
	canManage: boolean;
	origin: string;
	selectedId: string | null;
	tunnelGateBypassed: boolean;
	savedPositions?: Record<string, Position>;
}

export interface NodesGraphResult {
	nodes: InfraFlowNode[];
	edges: Edge[];
}

function tunnelEdgeClass(status: PublicTunnel['status']): string {
	if (status === 'healthy') return 'tramline-edge tramline-edge-healthy';
	if (status === 'down') return 'tramline-edge tramline-edge-error';
	return 'tramline-edge tramline-edge-warn';
}

function clampChildPosition(
	pos: Position,
	childW: number,
	childH: number,
	parentW: number,
	parentH: number
): Position {
	const minX = LAYOUT.GROUP_PAD;
	const maxX = Math.max(minX, parentW - childW - LAYOUT.GROUP_PAD);
	const minY = LAYOUT.GROUP_HEADER_H + LAYOUT.GROUP_PAD / 2;
	const maxY = Math.max(minY, parentH - childH - LAYOUT.GROUP_PAD);
	return {
		x: Math.min(Math.max(pos.x, minX), maxX),
		y: Math.min(Math.max(pos.y, minY), maxY)
	};
}

interface ProviderGroupLayout {
	groupNode: ProviderGroupFlowNode;
	children: (PoolFlowNode | MachineFlowNode | ProvisioningFlowNode)[];
	internalEdges: Edge[];
	width: number;
	height: number;
}

function buildProviderGroup(
	account: AdapterAccount,
	adapter: AdapterInfo | null,
	accountPools: NodePool[],
	accountNodes: NodeSummary[],
	accountPending: ProvisioningNode[],
	alertsByNode: Map<string, Alert[]>,
	canManage: boolean,
	selectedId: string | null,
	savedPositions: Record<string, Position>
): ProviderGroupLayout {
	const groupId = providerNodeId(account.id);
	const children: (PoolFlowNode | MachineFlowNode | ProvisioningFlowNode)[] = [];
	const internalEdges: Edge[] = [];
	const adapterName = adapter?.name ?? account.adapter;

	const topY = LAYOUT.GROUP_HEADER_H + LAYOUT.GROUP_PAD;
	const machineItems: (
		| { kind: 'machine'; node: NodeSummary; h: number }
		| { kind: 'provisioning'; pending: ProvisioningNode; h: number }
	)[] = [
		...accountNodes.map((n) => ({ kind: 'machine' as const, node: n, h: LAYOUT.MACHINE_H })),
		...accountPending.map((p) => ({
			kind: 'provisioning' as const,
			pending: p,
			h: LAYOUT.PROV_H
		}))
	];

	let contentW: number;
	let contentH: number;

	if (accountPools.length === 0 && machineItems.length === 0) {
		const width = LAYOUT.GROUP_EMPTY_W;
		const height = LAYOUT.GROUP_EMPTY_H;
		const groupNode: ProviderGroupFlowNode = {
			id: groupId,
			type: 'providerGroup',
			position: { x: 0, y: 0 },
			width,
			height,
			selected: selectedId === groupId,
			data: {
				account,
				adapter,
				nodeCount: accountNodes.length,
				poolCount: 0,
				provisioningCount: 0,
				canManage
			}
		};
		return { groupNode, children, internalEdges, width, height };
	}

	const hasPools = accountPools.length > 0;
	const hasMachines = machineItems.length > 0;
	const placedSpecs: {
		node: PoolFlowNode | MachineFlowNode | ProvisioningFlowNode;
		w: number;
		h: number;
	}[] = [];

	if (hasPools && hasMachines) {
		// Left column: pools; Right column(s): enrolled & provisioning machines
		let poolY = topY;
		for (const pool of accountPools) {
			const id = poolNodeId(pool.id);
			const node: PoolFlowNode = {
				id,
				type: 'pool',
				parentId: groupId,
				extent: 'parent',
				position: { x: LAYOUT.GROUP_PAD, y: poolY },
				selected: selectedId === id,
				data: { pool, canManage }
			};
			placedSpecs.push({ node, w: LAYOUT.CARD_W, h: LAYOUT.POOL_H });
			poolY += LAYOUT.POOL_H + LAYOUT.GROUP_ITEM_GAP;
		}
		const poolColBottom = poolY - LAYOUT.GROUP_ITEM_GAP;

		const machineCols = machineItems.length >= 4 ? 2 : 1;
		const machineStartX = LAYOUT.GROUP_PAD + LAYOUT.CARD_W + LAYOUT.GROUP_COL_GAP;
		const colHeights = Array.from({ length: machineCols }, () => topY);

		for (let i = 0; i < machineItems.length; i++) {
			const item = machineItems[i]!;
			const col = i % machineCols;
			const x = machineStartX + col * (LAYOUT.CARD_W + LAYOUT.GROUP_ITEM_GAP);
			const y = colHeights[col]!;
			colHeights[col] = y + item.h + LAYOUT.GROUP_ITEM_GAP;

			if (item.kind === 'machine') {
				const id = machineNodeId(item.node.id);
				const node: MachineFlowNode = {
					id,
					type: 'machine',
					parentId: groupId,
					extent: 'parent',
					position: { x, y },
					selected: selectedId === id,
					data: {
						node: item.node,
						adapterName,
						alerts: alertsByNode.get(item.node.id) ?? [],
						canManage
					}
				};
				placedSpecs.push({ node, w: LAYOUT.CARD_W, h: item.h });
				if (item.node.pool && accountPools.some((p) => p.id === item.node.pool?.id)) {
					internalEdges.push({
						id: `edge:${poolNodeId(item.node.pool.id)}->${id}`,
						source: poolNodeId(item.node.pool.id),
						target: id,
						animated: false,
						class: 'tramline-edge tramline-edge-subtle'
					});
				}
			} else {
				const id = provisioningNodeId(item.pending.id);
				const node: ProvisioningFlowNode = {
					id,
					type: 'provisioning',
					parentId: groupId,
					extent: 'parent',
					position: { x, y },
					selected: selectedId === id,
					data: { pending: item.pending, canManage }
				};
				placedSpecs.push({ node, w: LAYOUT.CARD_W, h: item.h });
			}
		}

		const machinesBottom = Math.max(...colHeights) - LAYOUT.GROUP_ITEM_GAP;
		contentW =
			machineStartX +
			machineCols * LAYOUT.CARD_W +
			(machineCols - 1) * LAYOUT.GROUP_ITEM_GAP +
			LAYOUT.GROUP_PAD;
		contentH = Math.max(poolColBottom, machinesBottom) + LAYOUT.GROUP_PAD;
	} else if (hasPools) {
		const cols = accountPools.length >= 4 ? 2 : 1;
		const colHeights = Array.from({ length: cols }, () => topY);
		for (let i = 0; i < accountPools.length; i++) {
			const pool = accountPools[i]!;
			const col = i % cols;
			const x = LAYOUT.GROUP_PAD + col * (LAYOUT.CARD_W + LAYOUT.GROUP_ITEM_GAP);
			const y = colHeights[col]!;
			colHeights[col] = y + LAYOUT.POOL_H + LAYOUT.GROUP_ITEM_GAP;
			const id = poolNodeId(pool.id);
			placedSpecs.push({
				node: {
					id,
					type: 'pool',
					parentId: groupId,
					extent: 'parent',
					position: { x, y },
					selected: selectedId === id,
					data: { pool, canManage }
				},
				w: LAYOUT.CARD_W,
				h: LAYOUT.POOL_H
			});
		}
		contentW = LAYOUT.GROUP_PAD * 2 + cols * LAYOUT.CARD_W + (cols - 1) * LAYOUT.GROUP_ITEM_GAP;
		contentH = Math.max(...colHeights) - LAYOUT.GROUP_ITEM_GAP + LAYOUT.GROUP_PAD;
	} else {
		const cols = machineItems.length >= 4 ? 2 : 1;
		const colHeights = Array.from({ length: cols }, () => topY);
		for (let i = 0; i < machineItems.length; i++) {
			const item = machineItems[i]!;
			const col = i % cols;
			const x = LAYOUT.GROUP_PAD + col * (LAYOUT.CARD_W + LAYOUT.GROUP_ITEM_GAP);
			const y = colHeights[col]!;
			colHeights[col] = y + item.h + LAYOUT.GROUP_ITEM_GAP;

			if (item.kind === 'machine') {
				const id = machineNodeId(item.node.id);
				placedSpecs.push({
					node: {
						id,
						type: 'machine',
						parentId: groupId,
						extent: 'parent',
						position: { x, y },
						selected: selectedId === id,
						data: {
							node: item.node,
							adapterName,
							alerts: alertsByNode.get(item.node.id) ?? [],
							canManage
						}
					},
					w: LAYOUT.CARD_W,
					h: item.h
				});
			} else {
				const id = provisioningNodeId(item.pending.id);
				placedSpecs.push({
					node: {
						id,
						type: 'provisioning',
						parentId: groupId,
						extent: 'parent',
						position: { x, y },
						selected: selectedId === id,
						data: { pending: item.pending, canManage }
					},
					w: LAYOUT.CARD_W,
					h: item.h
				});
			}
		}
		contentW = LAYOUT.GROUP_PAD * 2 + cols * LAYOUT.CARD_W + (cols - 1) * LAYOUT.GROUP_ITEM_GAP;
		contentH = Math.max(...colHeights) - LAYOUT.GROUP_ITEM_GAP + LAYOUT.GROUP_PAD;
	}

	const width = Math.max(LAYOUT.GROUP_EMPTY_W, contentW);
	const height = Math.max(LAYOUT.GROUP_EMPTY_H, contentH);

	for (const spec of placedSpecs) {
		const saved = savedPositions[spec.node.id];
		if (saved) {
			spec.node.position = clampChildPosition(saved, spec.w, spec.h, width, height);
		}
		children.push(spec.node);
	}

	const groupNode: ProviderGroupFlowNode = {
		id: groupId,
		type: 'providerGroup',
		position: { x: 0, y: 0 },
		width,
		height,
		selected: selectedId === groupId,
		data: {
			account,
			adapter,
			nodeCount: accountNodes.length,
			poolCount: accountPools.length,
			provisioningCount: accountPending.length,
			canManage
		}
	};

	return { groupNode, children, internalEdges, width, height };
}

/**
 * Builds the deterministic left-to-right infrastructure topology graph for `/nodes`.
 * Always emits parent `providerGroup` nodes strictly before their child nodes.
 */
export function buildNodesGraph(input: NodesGraphInput): NodesGraphResult {
	const saved = input.savedPositions ?? {};
	const localNode = input.nodes.find((n) => n.name === 'local') ?? null;
	const remoteNodes = input.nodes.filter((n) => n.name !== 'local');

	const alertsByNode = new Map<string, Alert[]>();
	for (const alert of input.alerts) {
		if (!alert.nodeId) continue;
		const list = alertsByNode.get(alert.nodeId) ?? [];
		list.push(alert);
		alertsByNode.set(alert.nodeId, list);
	}
	const localAlerts = localNode ? (alertsByNode.get(localNode.id)?.length ?? 0) : 0;

	const adapterById = new Map(input.adapters.map((a) => [a.id, a]));
	const accountIds = new Set(input.accounts.map((a) => a.id));

	const poolsByAccount = new Map<string, NodePool[]>();
	for (const pool of input.pools) {
		const list = poolsByAccount.get(pool.account.id) ?? [];
		list.push(pool);
		poolsByAccount.set(pool.account.id, list);
	}

	const nodesByAccount = new Map<string, NodeSummary[]>();
	const manualNodes: NodeSummary[] = [];
	for (const n of remoteNodes) {
		if (n.account && accountIds.has(n.account.id)) {
			const list = nodesByAccount.get(n.account.id) ?? [];
			list.push(n);
			nodesByAccount.set(n.account.id, list);
		} else {
			manualNodes.push(n);
		}
	}

	const pendingByAccount = new Map<string, ProvisioningNode[]>();
	for (const p of input.provisioning) {
		if (!accountIds.has(p.account.id)) continue;
		const list = pendingByAccount.get(p.account.id) ?? [];
		list.push(p);
		pendingByAccount.set(p.account.id, list);
	}

	const tunnel = input.access?.tunnel ?? null;
	const gateActive = isTunnelGateActive(input.access, input.tunnelGateBypassed);
	const hasDownstream = input.accounts.length > 0 || manualNodes.length > 0;

	// Build provider groups with internal child layouts
	const providerGroups = input.accounts.map((account) =>
		buildProviderGroup(
			account,
			adapterById.get(account.adapter) ?? null,
			poolsByAccount.get(account.id) ?? [],
			nodesByAccount.get(account.id) ?? [],
			pendingByAccount.get(account.id) ?? [],
			alertsByNode,
			input.canManage,
			input.selectedId,
			saved
		)
	);

	// Compute vertical stack for the downstream column (provider groups + manual machines)
	const downstreamItems: { height: number; applyY: (y: number, x: number) => void }[] = [];
	const downstreamX = tunnel ? LAYOUT.COL_GAP * 2 : LAYOUT.COL_GAP;

	for (const group of providerGroups) {
		downstreamItems.push({
			height: group.height,
			applyY: (y, x) => {
				group.groupNode.position = saved[group.groupNode.id] ?? { x, y };
			}
		});
	}

	const manualFlowNodes: MachineFlowNode[] = manualNodes.map((n) => ({
		id: machineNodeId(n.id),
		type: 'machine',
		position: { x: downstreamX, y: 0 },
		selected: input.selectedId === machineNodeId(n.id),
		data: {
			node: n,
			adapterName: 'Manual',
			alerts: alertsByNode.get(n.id) ?? [],
			canManage: input.canManage
		}
	}));

	for (const m of manualFlowNodes) {
		downstreamItems.push({
			height: LAYOUT.MACHINE_H,
			applyY: (y, x) => {
				m.position = saved[m.id] ?? { x, y };
			}
		});
	}

	const totalDownstreamHeight =
		downstreamItems.length > 0
			? downstreamItems.reduce((sum, item) => sum + item.height, 0) +
				(downstreamItems.length - 1) * LAYOUT.ROW_GAP
			: 0;

	let cursorY = -totalDownstreamHeight / 2;
	for (const item of downstreamItems) {
		item.applyY(cursorY, downstreamX);
		cursorY += item.height + LAYOUT.ROW_GAP;
	}

	const flowNodes: InfraFlowNode[] = [];
	const edges: Edge[] = [];

	// 1. Control Plane root node (always present)
	const cpNode: ControlPlaneFlowNode = {
		id: CONTROL_PLANE_ID,
		type: 'controlPlane',
		position: saved[CONTROL_PLANE_ID] ?? { x: 0, y: -LAYOUT.CP_H / 2 },
		selected: input.selectedId === CONTROL_PLANE_ID,
		data: {
			localNode,
			access: input.access,
			canManage: input.canManage,
			adminCount: input.adminCount,
			alertCount: localAlerts,
			origin: input.origin
		}
	};
	flowNodes.push(cpNode);

	// 2. Public Access Tunnel node (or fresh-install tunnel onboarding ghost)
	if (tunnel) {
		const tunnelNode: TunnelFlowNode = {
			id: TUNNEL_ID,
			type: 'tunnel',
			position: saved[TUNNEL_ID] ?? { x: LAYOUT.COL_GAP, y: -LAYOUT.TUNNEL_H / 2 },
			selected: input.selectedId === TUNNEL_ID,
			data: {
				tunnel,
				canManage: input.canManage
			}
		};
		flowNodes.push(tunnelNode);
		edges.push({
			id: `edge:${CONTROL_PLANE_ID}->${TUNNEL_ID}`,
			source: CONTROL_PLANE_ID,
			target: TUNNEL_ID,
			animated: tunnel.status === 'healthy' || tunnel.status === 'inactive',
			class: tunnelEdgeClass(tunnel.status)
		});
	} else if (input.canManage && gateActive && !hasDownstream) {
		flowNodes.push({
			id: GHOST_TUNNEL_ID,
			type: 'ghost',
			draggable: false,
			selectable: false,
			position: { x: LAYOUT.COL_GAP, y: -LAYOUT.GHOST_H / 2 },
			data: { kind: 'setup-tunnel' }
		});
		edges.push({
			id: `edge:${CONTROL_PLANE_ID}->${GHOST_TUNNEL_ID}`,
			source: CONTROL_PLANE_ID,
			target: GHOST_TUNNEL_ID,
			animated: false,
			class: 'tramline-edge tramline-edge-ghost'
		});
	}

	// 3. Downstream parent anchor (tunnel if present, else control plane)
	const anchorId = tunnel ? TUNNEL_ID : CONTROL_PLANE_ID;

	// 4. Provider groups (parent strictly before children)
	for (const group of providerGroups) {
		flowNodes.push(group.groupNode);
		flowNodes.push(...group.children);
		edges.push({
			id: `edge:${anchorId}->${group.groupNode.id}`,
			source: anchorId,
			target: group.groupNode.id,
			animated: true,
			class: 'tramline-edge'
		});
		edges.push(...group.internalEdges);
	}

	// 5. Standalone manual machines
	for (const manual of manualFlowNodes) {
		flowNodes.push(manual);
		edges.push({
			id: `edge:${anchorId}->${manual.id}`,
			source: anchorId,
			target: manual.id,
			animated: manual.data.node.status === 'online',
			class:
				manual.data.node.status === 'error' ? 'tramline-edge tramline-edge-error' : 'tramline-edge'
		});
	}

	// 6. Post-tunnel onboarding prompt when no providers/machines exist yet
	if (input.canManage && tunnel && !hasDownstream) {
		flowNodes.push({
			id: GHOST_PROVIDER_ID,
			type: 'ghost',
			draggable: false,
			selectable: false,
			position: { x: LAYOUT.COL_GAP * 2, y: -LAYOUT.GHOST_H / 2 },
			data: { kind: 'add-provider' }
		});
		edges.push({
			id: `edge:${TUNNEL_ID}->${GHOST_PROVIDER_ID}`,
			source: TUNNEL_ID,
			target: GHOST_PROVIDER_ID,
			animated: false,
			class: 'tramline-edge tramline-edge-ghost'
		});
	}

	return { nodes: flowNodes, edges };
}

const POSITIONS_KEY = 'tramline:nodes-canvas-positions:v1';
const VIEW_MODE_KEY = 'tramline:nodes-view-mode:v1';

export function loadSavedPositions(): Record<string, Position> {
	if (typeof localStorage === 'undefined') return {};
	try {
		const raw = localStorage.getItem(POSITIONS_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object') return {};
		const clean: Record<string, Position> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (
				value &&
				typeof value === 'object' &&
				typeof (value as Position).x === 'number' &&
				typeof (value as Position).y === 'number' &&
				Number.isFinite((value as Position).x) &&
				Number.isFinite((value as Position).y)
			) {
				clean[key] = { x: (value as Position).x, y: (value as Position).y };
			}
		}
		return clean;
	} catch {
		return {};
	}
}

export function savePositions(positions: Record<string, Position>): void {
	if (typeof localStorage === 'undefined') return;
	try {
		if (Object.keys(positions).length === 0) {
			localStorage.removeItem(POSITIONS_KEY);
		} else {
			localStorage.setItem(POSITIONS_KEY, JSON.stringify(positions));
		}
	} catch {
		// ignore storage quota errors
	}
}

export function loadViewMode(): 'canvas' | 'list' {
	if (typeof localStorage === 'undefined') return 'canvas';
	try {
		return localStorage.getItem(VIEW_MODE_KEY) === 'list' ? 'list' : 'canvas';
	} catch {
		return 'canvas';
	}
}

export function saveViewMode(mode: 'canvas' | 'list'): void {
	if (typeof localStorage === 'undefined') return;
	try {
		localStorage.setItem(VIEW_MODE_KEY, mode);
	} catch {
		// ignore
	}
}
