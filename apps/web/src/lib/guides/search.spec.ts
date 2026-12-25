import type { GuideSummary } from '@tramline/contracts';
import { describe, expect, it } from 'vitest';
import { GUIDES } from '../server/guides/guides';
import { searchGuides } from './search';

const guides: GuideSummary[] = GUIDES.map((guide) => ({
	...guide,
	steps: guide.steps.length,
	suggested: false
}));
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
		['hetz', 'add-machine']
	])('%s → %s', (query, id) => expect(first(query)).toBe(id));

	it('offers nothing until something meaningful is typed', () => {
		expect(searchGuides(guides, '  ')).toEqual([]);
		expect(searchGuides(guides, 'how do I')).toEqual([]);
	});
});
