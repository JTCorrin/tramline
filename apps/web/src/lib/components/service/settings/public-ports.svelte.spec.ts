import { DEFAULT_SERVICE_CONFIG, mergeConfig, type ServiceConfigPatch } from '@tramline/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import PublicPorts from './public-ports.svelte';

const vps = {
	id: 'node_1',
	name: 'vps',
	features: [] as string[],
	containment: { state: 'off', detail: null },
	mesh: { endpoint: '203.0.113.9:51820' }
};

function setup(networking: ServiceConfigPatch['networking'] = {}, node: string | null = null) {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json([vps]))
	);
	const staged: ServiceConfigPatch[] = [];
	const config = mergeConfig(DEFAULT_SERVICE_CONFIG, { networking, deploy: { node } });
	render(PublicPorts, {
		view: { effective: config, applied: config, staged: false },
		onstage: (patch: ServiceConfigPatch) => staged.push(patch)
	});
	return staged;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('public ports', () => {
	it('opens a port for anyone, the same in the container unless told otherwise', async () => {
		const staged = setup();
		await page.getByRole('button', { name: 'Add port' }).click();
		await page.getByLabelText('Port', { exact: true }).fill('993');
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		expect(staged).toEqual([
			{ networking: { publicPorts: [{ port: 993, target: 993, allow: ['0.0.0.0/0'] }] } }
		]);
	});

	it('limits a port to addresses, and says what is wrong', async () => {
		const staged = setup();
		await page.getByRole('button', { name: 'Add port' }).click();
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		await expect.element(page.getByRole('alert')).toHaveTextContent('Enter a port');
		await page.getByLabelText('Port', { exact: true }).fill('443');
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		await expect.element(page.getByRole('alert')).toHaveTextContent('kept for public domains');
		await page.getByLabelText('Port', { exact: true }).fill('5000');
		await page.getByLabelText('Container port').fill('80');
		await page.getByLabelText('Who can connect').click();
		await page.getByRole('option', { name: 'Only these addresses' }).click();
		await page.getByLabelText('Allowed addresses').fill('my-laptop');
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		await expect.element(page.getByRole('alert')).toHaveTextContent('Use IPv4 addresses');
		await page.getByLabelText('Allowed addresses').fill('203.0.113.7, 198.51.100.0/24');
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		expect(staged).toEqual([
			{
				networking: {
					publicPorts: [{ port: 5000, target: 80, allow: ['203.0.113.7', '198.51.100.0/24'] }]
				}
			}
		]);
	});

	it('chooses the machine, warns what stands in the way there, and closes a port', async () => {
		const publicPorts = [
			{ port: 25, target: 25, allow: ['0.0.0.0/0'] },
			{ port: 993, target: 993, allow: ['203.0.113.7'] }
		];
		const staged = setup({ publicPorts }, 'node_1');
		const notes = page.getByTestId('public-ports-notes');
		await expect.element(notes).toHaveTextContent('connect to 203.0.113.9');
		await expect.element(notes).toHaveTextContent("agent can't open public ports yet");
		await expect.element(notes).toHaveTextContent("can't limit who connects");
		await page.getByLabelText('Machine').click();
		await expect.element(page.getByRole('option', { name: 'vps' })).toBeVisible();
		await page.getByRole('option', { name: 'vps' }).click();
		await page.getByRole('button', { name: 'Close port 25' }).click();
		expect(staged.at(-1)).toEqual({ networking: { publicPorts: [publicPorts[1]] } });
	});
});
