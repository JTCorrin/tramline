import type { DrainNode, MovePlan, MoveServices, NodeSummary } from '@tramline/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import MoveServicesDialog from './move-services-dialog.svelte';

const calls = vi.hoisted(() => ({
	move: [] as MoveServices[],
	drain: [] as (DrainNode | undefined)[]
}));

const summary = (id: string, name: string, overrides: Partial<NodeSummary> = {}) =>
	({ id, name, status: 'online', draining: false, ...overrides }) as NodeSummary;

const item = (serviceId: string, service: string, problems: string[] = []) => ({
	serviceId,
	environmentId: 'env_1',
	service,
	environment: 'production',
	project: 'Shop',
	kind: serviceId === 'svc_db' ? ('data' as const) : ('stateless' as const),
	bytes: serviceId === 'svc_db' ? 2e9 : null,
	downtimeSeconds: serviceId === 'svc_db' ? 98 : 0,
	memoryMb: 512,
	cpus: 0.5,
	problems
});

vi.mock('#lib/api.js', async (original) => ({
	...(await original<typeof import('#lib/api.js')>()),
	api: () => ({
		nodes: {
			getAll: async () => [
				summary('node_a', 'local'),
				summary('node_b', 'big'),
				summary('node_c', 'gone', { status: 'offline' })
			],
			move: async (_id: string, input: MoveServices): Promise<MovePlan> => {
				calls.move.push(input);
				const all = [
					item('svc_db', 'db'),
					item('svc_web', 'web'),
					item('svc_gpu', 'trainer', ['It needs 1 GPU per replica'])
				];
				const services = input.services
					? all.filter((s) => input.services!.some((p) => p.serviceId === s.serviceId))
					: all;
				return {
					from: { id: 'node_a', name: 'local' },
					to: { id: 'node_b', name: 'big' },
					services,
					problems: [],
					moves: input.dryRun ? [] : services.map(() => ({}) as MovePlan['moves'][number])
				};
			},
			drain: async (_id: string, input?: DrainNode) => {
				calls.drain.push(input);
				return { moved: 1, kept: [{ deploymentId: 'dep_1', service: 'db' }], moves: [] };
			}
		}
	})
}));

describe('the move services dialog', () => {
	beforeEach(() => {
		calls.move.length = 0;
		calls.drain.length = 0;
	});

	it('lists what moving involves and moves the services picked', async () => {
		const ondone = vi.fn();
		render(MoveServicesDialog, { open: true, node: { id: 'node_a', name: 'local' }, ondone });

		const db = page.getByRole('checkbox', { name: 'Move db (production)' });
		await expect.element(db).toBeChecked();
		await expect.element(page.getByText('about 2.0 GB')).toBeVisible();
		await expect.element(page.getByText('It needs 1 GPU per replica')).toBeVisible();
		await expect
			.element(page.getByRole('checkbox', { name: 'Move trainer (production)' }))
			.toBeDisabled();

		// the GPU one can't go, so "all" is the other two
		await expect.element(page.getByRole('checkbox', { name: 'Select all' })).toBeChecked();
		await page.getByRole('checkbox', { name: 'Move web (production)' }).click();
		const submit = page.getByRole('button', { name: 'Move 1 service' });
		await expect.element(submit).toBeEnabled();
		await submit.click();

		await vi.waitFor(() => expect(ondone).toHaveBeenCalled());
		expect(calls.move.at(-1)).toEqual({
			to: 'node_b',
			services: [{ serviceId: 'svc_db', environmentId: 'env_1' }]
		});
	});

	it('drains, moving what stays when asked', async () => {
		const ondone = vi.fn();
		render(MoveServicesDialog, {
			open: true,
			node: { id: 'node_a', name: 'local' },
			mode: 'drain',
			ondone
		});
		await page.getByRole('switch', { name: 'Also move services with data' }).click();
		await expect.element(page.getByRole('combobox', { name: 'Move to' })).toMatchTextContent('big');
		await page.getByRole('button', { name: 'Drain' }).click();
		await vi.waitFor(() => expect(ondone).toHaveBeenCalled());
		expect(calls.drain).toEqual([{ moveTo: 'node_b' }]);
		expect(calls.move).toEqual([]);
	});
});
