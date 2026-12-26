import type { useSvelteFlow } from '@xyflow/svelte';

/**
 * Moves a canvas until a guide on it is readable and in sight: beside the
 * panel over its right side, when that's open and leaves room for it.
 */
export function revealGuide(
	flow: Pick<ReturnType<typeof useSvelteFlow>, 'getNode' | 'getZoom' | 'setCenter'>,
	nodeId: string,
	panel: Element | null
) {
	const node = flow.getNode(nodeId);
	const box = document.querySelector('.svelte-flow')?.getBoundingClientRect();
	if (!node || !box) return;
	const width = node.measured?.width ?? 320;
	const height = node.measured?.height ?? 320;
	const free = box.width - (panel?.getBoundingClientRect().width ?? 0);
	// on a small screen the panel covers everything; the guide is there once it's closed
	if (free < width + 16) return;
	const current = flow.getZoom();
	const zoom = current < 0.8 || current * width > free ? Math.min(1, free / (width + 32)) : current;
	// a tall guide is aligned to the top, so its first steps are what's seen
	const y = Math.min(height / 2, box.height / zoom / 2 - 24);
	void flow.setCenter(
		node.position.x + width / 2 + (box.width - free) / 2 / zoom,
		node.position.y + y,
		{ zoom, duration: 300 }
	);
}
