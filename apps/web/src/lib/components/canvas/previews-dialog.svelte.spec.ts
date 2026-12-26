import type { Environment, PreviewSettings, UpdatePreviewSettings } from '@tramline/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { Workspace } from '#lib/resources/workspace.svelte.js';
import PreviewsDialog from './previews-dialog.svelte';

const state = vi.hoisted(() => ({
	current: null as PreviewSettings,
	saved: [] as UpdatePreviewSettings[],
	disabled: 0
}));

vi.mock('#lib/api.js', async (original) => ({
	...(await original<typeof import('#lib/api.js')>()),
	api: () => ({
		projects: {
			previews: async () => state.current,
			setPreviews: async (_id: string, input: UpdatePreviewSettings) => {
				state.saved.push(input);
				return {
					baseEnvironmentId: input.baseEnvironmentId,
					maxPreviews: input.maxPreviews ?? 5,
					enabledBy: { id: 'user_1', name: 'Ada' },
					createdAt: new Date().toISOString()
				};
			},
			disablePreviews: async () => {
				state.disabled++;
			}
		}
	})
}));

const env = (id: string, name: string, pullRequest: Environment['pullRequest'] = null) => ({
	id,
	projectId: 'prj_1',
	name,
	pullRequest,
	createdAt: new Date().toISOString()
});

const workspace = {
	project: { id: 'prj_1', name: 'Shop' },
	environments: [
		env('env_prod', 'production'),
		env('env_staging', 'staging'),
		env('env_pr', 'pr-7', {
			repo: 'acme/api',
			number: 7,
			branch: 'feature',
			url: 'https://github.com/acme/api/pull/7'
		})
	]
} as unknown as Workspace;

beforeEach(() => {
	state.current = null;
	state.saved = [];
	state.disabled = 0;
});

describe('the pull request previews dialog', () => {
	it('turns previews on with a base that is not itself a preview', async () => {
		render(PreviewsDialog, { open: true, workspace });
		const base = page.getByRole('combobox', { name: 'Environment to copy' });
		await expect.element(base).toMatchTextContent('production');
		await expect.element(page.getByText('1 running now')).toBeInTheDocument();
		await expect.element(page.getByRole('button', { name: 'Turn off' })).not.toBeInTheDocument();

		await userEvent.click(base);
		expect(
			page
				.getByRole('option')
				.elements()
				.map((option) => option.textContent?.trim())
		).toEqual(['production', 'staging']);
		await userEvent.click(page.getByRole('option', { name: 'staging' }));
		await userEvent.fill(page.getByLabelText('At most, at once'), '3');
		await userEvent.click(page.getByRole('button', { name: 'Turn on previews' }));
		await vi.waitFor(() =>
			expect(state.saved).toEqual([{ baseEnvironmentId: 'env_staging', maxPreviews: 3 }])
		);
	});

	it('shows who turned them on, and turns them off', async () => {
		state.current = {
			baseEnvironmentId: 'env_staging',
			maxPreviews: 4,
			enabledBy: { id: 'user_2', name: 'Grace' },
			createdAt: new Date().toISOString()
		};
		render(PreviewsDialog, { open: true, workspace });
		await expect
			.element(page.getByRole('combobox', { name: 'Environment to copy' }))
			.toMatchTextContent('staging');
		await expect.element(page.getByText('Turned on by Grace')).toBeInTheDocument();
		await userEvent.click(page.getByRole('button', { name: 'Turn off' }));
		await vi.waitFor(() => expect(state.disabled).toBe(1));
	});
});
