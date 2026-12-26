import { describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import ApiTokens from './api-tokens.svelte';

describe('the API tokens card', () => {
	it("doesn't offer the admin scope to people who aren't install admins", async () => {
		render(ApiTokens, { tokens: [] });
		await expect.element(page.getByRole('switch', { name: 'Scope deploy' })).toBeInTheDocument();
		await expect.element(page.getByRole('switch', { name: 'Scope admin' })).not.toBeInTheDocument();
	});

	it('keeps admin tokens to 90 days at most', async () => {
		render(ApiTokens, { tokens: [], installAdmin: true });
		const expires = page.getByRole('combobox', { name: 'Expires' });
		await expect.element(expires).toMatchTextContent('90 days');

		// a longer expiry is cut to 30 days when admin is switched on
		await userEvent.click(expires);
		await userEvent.click(page.getByRole('option', { name: 'Never' }));
		await expect.element(expires).toMatchTextContent('Never');
		await userEvent.click(page.getByRole('switch', { name: 'Scope admin' }));
		await expect.element(expires).toMatchTextContent('30 days');

		await userEvent.click(expires);
		expect(
			page
				.getByRole('option')
				.elements()
				.map((option) => option.textContent?.trim())
		).toEqual(['30 days', '90 days']);
		await userEvent.keyboard('{Escape}');

		// and all of them come back once it's off
		await userEvent.click(page.getByRole('switch', { name: 'Scope admin' }));
		await userEvent.click(expires);
		await expect.element(page.getByRole('option', { name: 'Never' })).toBeInTheDocument();
	});
});
