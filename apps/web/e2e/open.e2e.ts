import { INGRESS_PORT } from '../playwright.config';
import { ALL_NODES_ONLINE, createProject, expect, signUp, test } from './helpers';

test.skip(process.env.TRAMLINE_E2E_DOCKER !== '1', 'needs Docker: set TRAMLINE_E2E_DOCKER=1');
test.setTimeout(600_000);

test('open a private service: only the person who opened it gets in', async ({
	page,
	context,
	request
}) => {
	await signUp(page);
	await createProject(page, 'Private');
	await expect(page.getByTestId('node-status')).toHaveText(ALL_NODES_ONLINE, {
		timeout: 30_000
	});

	// a service with a port and no public domain, like Studio
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByRole('option', { name: 'Docker Image' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Image').fill('traefik/whoami');
	await dialog.getByRole('button', { name: 'Add service' }).click();
	const panel = page.getByTestId('service-panel');
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await page.getByLabel('Port').fill('80');
	await page.getByLabel('Port').press('Enter');
	await page.getByTestId('changes-bar').getByRole('button', { name: 'Deploy' }).click();
	const node = page.getByTestId('service-node').filter({ hasText: 'whoami' });
	await expect(node).toContainText('Online', { timeout: 540_000 });
	await expect(panel.getByTestId('service-url')).toHaveCount(0);

	// Open: a new tab on the service's own address, let in with a key of its own
	const [tab] = await Promise.all([
		context.waitForEvent('page'),
		panel.getByRole('button', { name: 'Open' }).click()
	]);
	// the edge may get the key a moment after the tab does; its page looks again
	await expect(tab.locator('body')).toContainText('Hostname:', { timeout: 30_000 });
	const address = new URL(tab.url());
	expect(address.hostname).toMatch(/^whoami-[0-9a-f]{6}\.localhost$/);
	expect(address.port).toBe(String(INGRESS_PORT));
	// the key left the address and the history: it's a cookie for this host only
	expect(address.pathname).toBe('/');
	expect(address.hash).toBe('');
	const [cookie] = (await context.cookies(address.origin)).filter(
		(c) => c.name === 'tramline_open'
	);
	expect(cookie!.value).toMatch(/^[0-9a-f]{64}$/);
	expect(cookie!.domain).toBe(address.hostname);

	// without the key, or with a wrong one, the service is never reached
	const at = (headers: Record<string, string>) =>
		request.get(`http://127.0.0.1:${INGRESS_PORT}/`, {
			headers: { host: address.hostname, ...headers }
		});
	for (const headers of [{}, { cookie: `tramline_open=${'0'.repeat(64)}` }] as Record<
		string,
		string
	>[]) {
		const response = await at(headers);
		expect(response.status()).toBe(401);
		const text = await response.text();
		expect(text).toContain('This service is private');
		expect(text).not.toContain('Hostname:');
	}
	expect((await at({ cookie: `tramline_open=${cookie!.value}` })).status()).toBe(200);
});
