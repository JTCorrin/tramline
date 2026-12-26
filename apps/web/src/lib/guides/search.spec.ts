import type { GuideSummary } from '@tramline/contracts';
import { describe, expect, it } from 'vitest';
import { GUIDES } from '../server/guides/guides';
import { NODES_GUIDES } from '../server/guides/nodes-guides';
import { searchGuides } from './search';

const summary =
	(canvas: GuideSummary['canvas']) => (guide: (typeof GUIDES | typeof NODES_GUIDES)[number]) => ({
		...guide,
		canvas,
		steps: guide.steps.length,
		suggested: false
	});
const guides: GuideSummary[] = [
	...GUIDES.map(summary('project')),
	...NODES_GUIDES.map(summary('nodes'))
];
const first = (query: string) => searchGuides(guides, query)[0]?.id;

describe('searchGuides', () => {
	it.each([
		['backup', 'backups'],
		['how do I restore my database', 'backups'],
		['postgres', 'connect-database'],
		['connect a database', 'connect-database'],
		['https certificate', 'custom-domain'],
		['DNS', 'custom-domain'],
		['deploy my github repo', 'deploy-github'],
		['new server', undefined],
		['add a server', 'add-machine'],
		['hetz', 'provider-hetzner'],
		['add aws', 'provider-aws'],
		['proxmox', 'provider-proxmox'],
		['cloudflare tunnel', 'public-address'],
		['autoscaling', 'node-pool'],
		['drain a node', undefined],
		['drain', 'empty-machine'],
		['gpu', 'provider-lambda']
	])('%s → %s', (query, id) => expect(first(query)).toBe(id));

	it('offers nothing until something meaningful is typed', () => {
		expect(searchGuides(guides, '  ')).toEqual([]);
		expect(searchGuides(guides, 'how do I')).toEqual([]);
	});
});
