import type { DesiredState, DesiredTransfer } from '@tramline/contracts';
import { describe, expect, it, vi } from 'vitest';
import { FakeRuntime } from './testing';
import { transferAlias, transferHelperName, Transfers } from './transfers';

const IMAGE = 'ghcr.io/jtcorrin/tramline-agent:test';

function setup() {
	const runtime = new FakeRuntime();
	runtime.pulled.add(IMAGE);
	const held = new Set<string>();
	const released: string[] = [];
	const transfers = new Transfers(runtime, {
		nodeId: () => 'node_a',
		agentImage: IMAGE,
		hold: (names) => names.forEach((n) => held.add(n)),
		release: (names) => {
			names.forEach((n) => held.delete(n));
			released.push(...names);
		},
		log: () => {}
	});
	return { runtime, transfers, held, released };
}

const state = (transfers: DesiredTransfer[]) => ({ transfers }) as unknown as DesiredState;
const job = (role: 'send' | 'receive', extra: Partial<DesiredTransfer> = {}): DesiredTransfer => ({
	id: 'move_1',
	role,
	volume: 'tl-volume_1',
	port: 19_600,
	token: 'token',
	stop: role === 'send' ? ['tl-deployment_1-0'] : [],
	...extra
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const SHA = 'a'.repeat(64);

describe('Transfers', () => {
	it('receives into the volume, in a helper the mesh delivers to', async () => {
		const { runtime, transfers } = setup();
		runtime.onExec = (cmd, options) => {
			options.onLine('stdout', JSON.stringify({ bytes: 512, total: 1024 }));
			options.onLine('stdout', JSON.stringify({ done: true, bytes: 1024, sha256: SHA }));
			return 0;
		};
		transfers.sync(state([job('receive')]));
		await settle();

		expect(runtime.volumes.get('tl-volume_1')).toMatchObject({ 'tramline.node': 'node_a' });
		const exec = runtime.execs[0]!;
		expect(exec.container).toBe(transferHelperName('move_1'));
		expect(exec.cmd.at(-1)).toBe('receive');
		expect(JSON.parse(exec.env!.TRAMLINE_TRANSFER!)).toMatchObject({
			port: 19_600,
			token: 'token'
		});
		expect(runtime.calls).toContain(`remove ${transferHelperName('move_1')}`);
		expect(transfers.reports).toEqual([
			{
				id: 'move_1',
				role: 'receive',
				state: 'succeeded',
				bytes: 1024,
				total: 1024,
				sha256: SHA,
				error: null
			}
		]);
		expect(transferAlias('move_1')).toBe('move_1.transfer.mesh.tramline.internal');
	});

	it('probes before stopping the service, and keeps it stopped until the move is settled', async () => {
		const { runtime, transfers, held, released } = setup();
		const order: string[] = [];
		runtime.onExec = (cmd, options) => {
			order.push(`${cmd.at(-1)} (held: ${[...held].join(',') || 'none'})`);
			if (cmd.at(-1) === 'send') {
				options.onLine('stdout', JSON.stringify({ done: true, bytes: 2048, sha256: SHA }));
			} else options.onLine('stdout', JSON.stringify({ done: true }));
			return 0;
		};
		transfers.sync(state([job('send')]));
		await settle();

		expect(order).toEqual(['probe (held: none)', 'send (held: tl-deployment_1-0)']);
		expect(runtime.stopped).toContain('tl-deployment_1-0');
		expect(transfers.reports[0]).toMatchObject({ state: 'succeeded', bytes: 2048, sha256: SHA });
		// still asked for: the control plane hasn't switched yet
		transfers.sync(state([job('send')]));
		expect(held.has('tl-deployment_1-0')).toBe(true);

		transfers.sync(state([]));
		expect(released).toEqual(['tl-deployment_1-0']);
		expect(transfers.reports).toEqual([]);
	});

	it("never stops the service when the receiver can't be reached", async () => {
		const { runtime, transfers, held } = setup();
		runtime.onExec = (_cmd, options) => {
			options.onLine('stdout', JSON.stringify({ error: "Couldn't reach the other node" }));
			return 1;
		};
		transfers.sync(state([job('send')]));
		await settle();
		expect(runtime.stopped).toEqual([]);
		expect(held.size).toBe(0);
		expect(transfers.reports[0]).toMatchObject({
			state: 'failed',
			error: "Couldn't reach the other node"
		});
	});

	it('lets the service go when the move is called off mid-copy', async () => {
		const { runtime, transfers, held, released } = setup();
		let finish!: (code: number) => void;
		runtime.onExec = (cmd, options) => {
			if (cmd.at(-1) === 'probe') {
				options.onLine('stdout', JSON.stringify({ done: true }));
				return 0;
			}
			return new Promise<number>((resolve) => (finish = resolve));
		};
		transfers.sync(state([job('send')]));
		await settle();
		expect(held.has('tl-deployment_1-0')).toBe(true);

		transfers.sync(state([]));
		await settle();
		expect(runtime.calls).toContain(`remove ${transferHelperName('move_1')}`);
		finish(137);
		await settle();
		expect(released).toEqual(['tl-deployment_1-0']);
		expect(transfers.reports).toEqual([]);
	});

	it('removes helpers an earlier run left behind', async () => {
		const { runtime, transfers } = setup();
		await runtime.run({
			name: transferHelperName('move_old'),
			image: IMAGE,
			env: {},
			network: 'tl-mesh-node_a',
			aliases: [],
			restart: { name: 'no', maxRetries: 0 },
			security: { capabilities: [], pidsLimit: 1, memoryMb: 1, readOnlyRootFilesystem: true },
			labels: { 'tramline.managed': 'true', 'tramline.node': 'node_a', 'tramline.role': 'transfer' }
		});
		const remove = vi.spyOn(runtime, 'remove');
		await transfers.reap();
		expect(remove).toHaveBeenCalledWith(transferHelperName('move_old'));
	});
});
