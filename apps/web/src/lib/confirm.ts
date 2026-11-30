export interface ConfirmRequest {
	title: string;
	description: string;
	confirmLabel?: string;
	cancelLabel?: string;
	destructive?: boolean;
}

export interface ActiveConfirm extends ConfirmRequest {
	id: number;
}

interface PendingConfirm {
	active: ActiveConfirm;
	resolve: (accepted: boolean) => void;
}

type ConfirmListener = (request: ActiveConfirm | null) => void;

let nextId = 1;
const queue: PendingConfirm[] = [];
const listeners = new Set<ConfirmListener>();

function notify() {
	const active = queue[0]?.active ?? null;
	for (const listener of listeners) listener(active);
}

/**
 * Opens the app-wide confirmation dialog and resolves with the user's choice.
 * Calls are queued sequentially if another dialog is already open.
 */
export function confirmAction(request: ConfirmRequest): Promise<boolean> {
	if (listeners.size === 0) return Promise.resolve(false);
	return new Promise<boolean>((resolve) => {
		queue.push({ active: { id: nextId++, ...request }, resolve });
		if (queue.length === 1) notify();
	});
}

/** Resolves the confirmation matching `id` (if currently active) and advances the queue. */
export function resolveConfirm(id: number, accepted: boolean): void {
	if (queue[0]?.active.id !== id) return;
	const current = queue.shift()!;
	current.resolve(accepted);
	notify();
}

/** Subscribes the UI host to the active confirmation request; returns unsubscribe. */
export function subscribeConfirm(listener: ConfirmListener): () => void {
	listeners.add(listener);
	listener(queue[0]?.active ?? null);
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) {
			while (queue.length) queue.shift()!.resolve(false);
		}
	};
}
