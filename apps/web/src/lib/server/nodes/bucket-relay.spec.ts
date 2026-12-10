import { describe, expect, it } from 'vitest';
import { answerBucketRequest, pendingBucketRequests, relay } from './bucket-relay';

const request = {
	container: 'tl-dep_g-0',
	network: 'tl-env_1',
	method: 'GET' as const,
	path: '/tl-files',
	port: 3900,
	headers: {},
	body: null
};

describe('relayed bucket requests', () => {
	it("give up when the node doesn't answer, and leave its desired state", async () => {
		const waiting = relay('node_slow', request, 20);
		expect(pendingBucketRequests('node_slow')).toHaveLength(1);
		expect(pendingBucketRequests('node_other')).toEqual([]);
		await expect(waiting).rejects.toThrow('did not answer in time');
		expect(pendingBucketRequests('node_slow')).toEqual([]);
	});

	it('are answered once, by their own node', async () => {
		const waiting = relay('node_1', request);
		const [sent] = pendingBucketRequests('node_1');
		expect(sent).toEqual({ id: expect.stringMatching(/^brq_[0-9a-f]{24}$/), ...request });
		const ok = { ok: true as const, status: 200, headers: { etag: '"e"' }, body: 'aGk=' };
		expect(answerBucketRequest('node_1', sent!.id, ok)).toBe(true);
		expect(answerBucketRequest('node_1', sent!.id, ok)).toBe(false);
		expect(await waiting).toEqual({
			status: 200,
			headers: { etag: '"e"' },
			body: Buffer.from('hi')
		});
	});
});
