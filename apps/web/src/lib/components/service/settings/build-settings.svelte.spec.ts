import { DEFAULT_SERVICE_CONFIG, type ServiceConfigPatch } from '@tramline/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import BuildSettings from './build-settings.svelte';

const imageConfig = {
	...DEFAULT_SERVICE_CONFIG,
	source: { type: 'image' as const, image: 'supabase/edge-runtime:v1.79.2' }
};

function setup() {
	// the repositories the GitHub App can see
	vi.stubGlobal(
		'fetch',
		vi.fn(async () =>
			Response.json([
				{
					installationId: 'inst_7',
					fullName: 'acme/app',
					private: true,
					defaultBranch: 'release',
					url: 'https://github.com/acme/app'
				}
			])
		)
	);
	const staged: ServiceConfigPatch[] = [];
	render(BuildSettings, {
		view: { effective: imageConfig, applied: imageConfig } as never,
		onstage: (patch: ServiceConfigPatch) => staged.push(patch)
	});
	return staged;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('build settings', () => {
	it('connects one of your GitHub repositories in place of the image', async () => {
		const staged = setup();
		await page.getByRole('button', { name: 'Connect a repository' }).click();
		await page.getByRole('button', { name: 'acme/app' }).click();
		await page.getByRole('button', { name: 'Connect', exact: true }).click();

		await expect
			.poll(() => staged)
			.toEqual([
				{
					source: {
						type: 'repo',
						repo: 'https://github.com/acme/app',
						branch: 'release',
						rootDirectory: '/',
						installationId: 'inst_7',
						autoDeploy: true
					}
				}
			]);
		await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
	});

	it('connects a public repository by its URL', async () => {
		const staged = setup();
		await page.getByRole('button', { name: 'Connect a repository' }).click();
		const dialog = page.getByRole('dialog');
		await userEvent.fill(dialog.getByLabelText('Repository'), 'https://github.com/acme/other');
		await userEvent.fill(dialog.getByLabelText('Branch'), 'main');
		await page.getByRole('button', { name: 'Connect', exact: true }).click();

		await expect
			.poll(() => staged[0]?.source)
			.toMatchObject({
				type: 'repo',
				repo: 'https://github.com/acme/other',
				branch: 'main',
				installationId: null
			});
	});
});
