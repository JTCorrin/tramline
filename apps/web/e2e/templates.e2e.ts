import type { Page } from '@playwright/test';
import { createProject, expect, signUp, test } from './helpers';

const node = (page: Page, name: string) =>
	page.getByTestId('service-node').filter({ hasText: name });

test('a new project from a template lands on its canvas, staged, with its notes', async ({
	page
}) => {
	await signUp(page);
	await page.getByRole('button', { name: 'From a template', exact: true }).click();
	const dialog = page.getByTestId('template-dialog');
	const gallery = dialog.getByTestId('template-gallery');
	for (const name of ['Supabase', 'Convex', 'n8n', 'Forgejo', 'Mail server', 'Uptime Kuma']) {
		await expect(gallery.getByTestId('template-card').filter({ hasText: name })).toHaveCount(1);
	}
	await gallery.getByTestId('template-card').filter({ hasText: 'n8n' }).click();

	// what it adds, before it's added
	await expect(dialog.getByTestId('template-services')).toContainText('n8n');
	await expect(dialog.getByTestId('template-services')).toContainText('postgres');
	await expect(dialog.getByLabel('Project name')).toHaveValue('n8n');
	await dialog.getByLabel('Project name').fill('Automation');
	await dialog.getByLabel(/Time zone/).fill('Europe/London');
	await dialog.getByRole('button', { name: 'Add to canvas' }).click();

	await expect(dialog.getByTestId('template-notes')).toContainText('create the owner account');
	await dialog.getByRole('button', { name: 'Open project' }).click();
	await expect(page).toHaveTitle('Automation · Tramline');
	await expect(node(page, 'n8n')).toContainText('staged');
	await expect(node(page, 'postgres')).toContainText('staged');
	// n8n references its database, which draws an edge
	await expect(page.locator('.svelte-flow__edge')).toHaveCount(1);
	await expect(page.getByTestId('changes-bar')).toContainText('Apply 2 changes');

	// the encryption key was generated and sealed
	await node(page, 'n8n').click();
	await page.getByTestId('service-panel').getByRole('tab', { name: 'Variables' }).click();
	const key = page.getByTestId('variables').locator('li').filter({ hasText: 'N8N_ENCRYPTION_KEY' });
	await expect(key).toContainText(/sealed/i);
	// values are masked until revealed; the answer itself is checked in the unit tests
	await expect(page.getByTestId('variables')).toContainText('GENERIC_TIMEZONE');
});

test('an empty canvas offers templates, and the palette lists them by name', async ({ page }) => {
	await signUp(page);
	await createProject(page, 'Status');
	await page
		.getByTestId('empty-canvas')
		.getByRole('button', { name: 'Start from a template' })
		.click();
	const dialog = page.getByTestId('template-dialog');
	await expect(dialog.getByTestId('template-gallery')).toBeVisible();
	await page.keyboard.press('Escape');

	await page.keyboard.press('ControlOrMeta+k');
	await page.getByRole('option', { name: /Uptime Kuma/ }).click();
	await expect(dialog).toContainText('Uptime monitoring with a status page');
	await dialog.getByRole('button', { name: 'Add to canvas' }).click();
	await expect(dialog.getByTestId('template-notes')).toBeVisible();
	await dialog.getByRole('button', { name: 'Done' }).click();
	await expect(node(page, 'uptime-kuma')).toContainText('staged');
	await expect(page.getByTestId('changes-bar')).toContainText('Apply 1 change');
});

test("an organization's own templates: in a section of their own, installed, saved from an environment, deleted", async ({
	page
}) => {
	await signUp(page);
	const saved = await page.request.post('/api/v1/templates', {
		data: {
			id: 'whoami-stack',
			version: 1,
			name: 'Whoami stack',
			tagline: 'Our echo service',
			description: 'Saved by the e2e test.',
			icon: 'layout-template',
			services: [
				{
					key: 'whoami',
					name: 'whoami',
					image: `traefik/whoami@sha256:${'c'.repeat(64)}`,
					config: { networking: { port: 80 } }
				}
			]
		}
	});
	expect(saved.status()).toBe(201);

	await createProject(page, 'Echo');
	await page
		.getByTestId('empty-canvas')
		.getByRole('button', { name: 'Start from a template' })
		.click();
	const dialog = page.getByTestId('template-dialog');
	await expect(dialog.getByTestId('template-gallery')).not.toContainText('Whoami stack');
	const own = dialog.getByTestId('organization-templates');
	await expect(dialog).toContainText("Your organization's");
	await own.getByTestId('template-card').filter({ hasText: 'Whoami stack' }).click();
	await dialog.getByRole('button', { name: 'Add to canvas' }).click();
	await dialog.getByRole('button', { name: 'Done' }).click();
	await expect(node(page, 'whoami')).toContainText('staged');

	// saved again as a template of this project's own: its image is pinned already, so it can go
	await page.getByTestId('environment-switcher').click();
	await page.getByRole('menuitem', { name: 'Save as template…' }).click();
	const save = page.getByTestId('save-template');
	await expect(save.getByLabel('Name')).toHaveValue('Echo');
	await expect(save.getByLabel('Id')).toHaveValue('echo');
	await save.getByLabel('Tagline').fill('The echo service, again');
	await save.getByRole('button', { name: 'Save template' }).click();
	await expect(save).toContainText('Echo is saved');
	await expect(save).toContainText('1 service runs the image it last ran here');
	await expect(save.getByRole('link', { name: 'tramline.json' })).toBeVisible();
	await save.getByRole('button', { name: 'Done' }).click();

	// deleting one takes it out of the gallery; what it added stays
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByRole('option', { name: /Whoami stack/ }).click();
	await dialog.getByRole('button', { name: 'Delete template' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Delete template' }).click();
	await expect(own.getByTestId('template-card')).toHaveCount(1);
	await expect(own).toContainText('The echo service, again');
	await page.keyboard.press('Escape');
	await expect(node(page, 'whoami')).toBeVisible();
});
