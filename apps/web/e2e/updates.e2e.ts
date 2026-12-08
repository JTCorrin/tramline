import { becomeInstallAdmin, expect, test } from './helpers';

test("the control plane says which version it runs, and doesn't offer releases to a build", async ({
	page
}) => {
	await becomeInstallAdmin(page);
	await page.goto('/nodes');
	await page.getByTestId('control-plane-node').click();
	const version = page.getByTestId('node-inspector').getByTestId('control-plane-version');
	// the tests run a development build, with checks off
	await expect(version).toContainText('Tramline dev · not a release');
	await expect(version.getByTestId('install-update')).toHaveCount(0);

	const status = await page.request.get('/api/v1/updates');
	expect(status.ok()).toBe(true);
	expect(await status.json()).toMatchObject({
		current: 'dev',
		release: false,
		checking: false,
		available: false,
		blocked: expect.stringMatching(/development build, not a release/)
	});
	const install = await page.request.post('/api/v1/updates', { data: { version: '0.2.0' } });
	expect(install.status()).toBe(409);
});
