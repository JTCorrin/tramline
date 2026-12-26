import {
	DEFAULT_SERVICE_CONFIG,
	mergeConfig,
	type CanvasService,
	type ServiceConfigPatch
} from '@tramline/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import NetworkingSettings from './networking-settings.svelte';

function setup(networking: ServiceConfigPatch['networking']) {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json([]))
	);
	const staged: ServiceConfigPatch[] = [];
	const config = mergeConfig(DEFAULT_SERVICE_CONFIG, { networking });
	render(NetworkingSettings, {
		service: { kind: 'image', name: 'mail', icon: null } as CanvasService,
		environmentName: 'production',
		view: { effective: config, applied: config, staged: false },
		onstage: (patch: ServiceConfigPatch) => staged.push(patch)
	});
	return staged;
}

const own = () => page.getByRole('switch', { name: 'Only for other services' });
const website = () => page.getByRole('switch', { name: 'Public domain' });

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('a port that isn’t a website', () => {
	it('can be kept for other services, when the service opens ports of its own', async () => {
		const staged = setup({
			port: 2526,
			publicPorts: [{ port: 25, target: 25, allow: ['0.0.0.0/0'] }]
		});
		await own().click();
		expect(staged).toEqual([{ networking: { privatePort: true } }]);
	});

	it('gets no public domain, and can be opened up again', async () => {
		const staged = setup({ port: 2526, privatePort: true, publicDomain: true });
		await expect.element(website()).toBeDisabled();
		await expect.element(website()).not.toBeChecked();
		await own().click();
		expect(staged).toEqual([{ networking: { privatePort: false } }]);
	});

	it('isn’t offered for an ordinary website', async () => {
		setup({ port: 8080 });
		await expect.element(website()).toBeEnabled();
		await expect.element(own()).not.toBeInTheDocument();
	});
});
