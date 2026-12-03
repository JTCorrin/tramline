import type { NodeSummary } from '@tramline/contracts';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import TunnelSetupDialog from './tunnel-setup-dialog.svelte';

const node = (overrides: Partial<NodeSummary>) =>
	({
		id: 'node_local',
		name: 'local',
		status: 'online',
		features: ['tunnel', 'tunnel-routes'],
		lastSeenAt: new Date().toISOString(),
		...overrides
	}) as NodeSummary;

describe('the tunnel setup dialog', () => {
	it('keeps what was typed when the page refreshes its nodes', async () => {
		// reactive props, as a parent passes them
		const props = $state({ open: true, nodes: [node({})], oncreated: () => {} });
		render(TunnelSetupDialog, props);
		const token = page.getByLabelText('Cloudflare API token');
		await userEvent.type(token, 'cf-token-typed-by-hand');

		// the Nodes page polls, and passes a fresh array of the same nodes
		props.nodes = [node({ lastSeenAt: new Date().toISOString() })];
		await tick();
		props.nodes = [node({}), node({ id: 'node_2', name: 'gcp-1' })];
		await tick();

		await expect.element(token).toHaveValue('cf-token-typed-by-hand');
	});
});
