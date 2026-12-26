import type { AdapterOffer } from '@tramline/contracts';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import PoolSizesField from './pool-sizes-field.svelte';

const offer = (id: string, memoryMb: number, hourly: number): AdapterOffer => ({
	id,
	region: 'eu-1',
	name: id,
	vcpus: 2,
	memoryMb,
	diskGb: 40,
	arch: 'amd64',
	gpu: null,
	hourly,
	spotHourly: null,
	egressPerGb: null,
	includedEgressGb: null
});

describe('the pool sizes field', () => {
	it('adds the next bigger size, and removes one again', async () => {
		const props = $state({
			id: 'pool-size',
			offers: [offer('small', 2048, 0.01), offer('medium', 4096, 0.02), offer('large', 8192, 0.04)],
			offer: 'small',
			extra: [] as string[]
		});
		render(PoolSizesField, props);
		await expect.element(page.getByText('Size', { exact: true })).toBeInTheDocument();

		await userEvent.click(page.getByRole('button', { name: 'Add a size' }));
		await tick();
		expect(props.extra).toEqual(['medium']);
		await expect.element(page.getByText('It adds the cheapest size that fits')).toBeInTheDocument();

		await userEvent.click(page.getByRole('button', { name: 'Add a size' }));
		await tick();
		expect(props.extra).toEqual(['medium', 'large']);
		// every size is chosen: nothing left to add
		await expect.element(page.getByRole('button', { name: 'Add a size' })).not.toBeInTheDocument();

		await userEvent.click(page.getByRole('button', { name: /^Remove medium/ }));
		await tick();
		expect(props.extra).toEqual(['large']);
	});

	it('warns about a size too small to join, wherever it is in the list', async () => {
		const props = $state({
			id: 'pool-size',
			offers: [offer('tiny', 512, 0.004), offer('small', 2048, 0.01)],
			offer: 'small',
			extra: ['tiny']
		});
		render(PoolSizesField, props);
		await expect.element(page.getByTestId('too-small')).toMatchTextContent('512 MB is too little');
	});
});
