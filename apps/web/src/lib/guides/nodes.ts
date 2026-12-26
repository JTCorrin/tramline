import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { api } from '#lib/api.js';

/** Puts a guide on the Nodes canvas, and goes there. */
export async function openNodesGuide(guide: string) {
	const added = await api().nodesGuides.add({ guide });
	// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved, with a query
	await goto(`${resolve('/(app)/nodes')}?guide=${added.id}`);
}
