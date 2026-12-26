import { getContext, setContext } from 'svelte';

export interface NodesCanvasActions {
	openAddPalette: () => void;
	/** Opens the guide picker. */
	openGuides: () => void;
	openTunnelSetup: () => void;
	openAddProvider: (adapterId?: string) => void;
	openProvisionMachine: (accountId?: string | 'manual') => void;
	openCreatePool: (accountId?: string) => void;
	testAccount: (accountId: string) => void;
	removeAccount: (accountId: string) => void;
	removeTunnel: () => void;
	cordonNode: (nodeId: string, cordoned: boolean) => void;
	/** Opens the drain dialog, which can also move what draining leaves. */
	drainNode: (nodeId: string) => void;
	moveServices: (nodeId: string) => void;
	removeNode: (nodeId: string) => void;
	destroyProvisioning: (pendingId: string) => void;
}

const KEY = Symbol('nodes-canvas-actions');

export function setNodesCanvasActions(actions: NodesCanvasActions) {
	setContext(KEY, actions);
}

export function getNodesCanvasActions(): NodesCanvasActions {
	return getContext<NodesCanvasActions>(KEY);
}
