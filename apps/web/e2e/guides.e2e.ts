import type { Page } from '@playwright/test';
import { createProject, expect, signUp, test } from './helpers';

const guide = (page: Page) => page.getByTestId('guide-node');
const step = (page: Page, title: string) =>
	guide(page).getByTestId('guide-step').filter({ hasText: title });

/** Whether the whole guide can be seen next to the open service panel. */
async function besidePanel(page: Page) {
	const card = await guide(page).boundingBox();
	const panel = await page.getByTestId('service-panel').boundingBox();
	return card!.x >= 0 && card!.x + card!.width <= panel!.x;
}

test.beforeEach(async ({ page }) => {
	await signUp(page);
	await createProject(page, 'Shop');
});

test('find a guide by what you want to do, and follow it on the canvas', async ({ page }) => {
	// the picker offers what fits the project, not everything
	await page.getByRole('button', { name: 'Show me how' }).click();
	const results = page.getByTestId('guide-results');
	await expect(results.getByRole('option')).toHaveCount(1);
	await expect(results.getByRole('option')).toContainText('Deploy an app from GitHub');

	// a topic narrows it, and so does a search, which also finds pages of the docs
	await page.getByRole('button', { name: 'Domains' }).click();
	await expect(results.getByRole('option')).toHaveCount(1);
	await expect(results.getByRole('option')).toContainText('Use your own domain');
	await page.getByPlaceholder('What do you want to do?').fill('connect a database');
	await expect(results.getByRole('option').first()).toContainText('Add a database and connect it');
	await expect(results.getByText('Read in the docs')).toBeVisible();
	await results.getByRole('option').first().click();

	await expect(guide(page)).toBeInViewport({ ratio: 1 });
	await expect(guide(page).getByTestId('guide-progress')).toHaveText('0 of 4');

	// its button adds the database, and the step ticks itself
	await guide(page).getByRole('button', { name: 'Add PostgreSQL' }).click();
	await expect(step(page, 'Add a database')).toHaveAttribute('data-done', 'true');
	await expect.poll(() => besidePanel(page)).toBe(true);

	// add an app from the palette: the guide is then about it
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByRole('option', { name: 'Docker Image' }).click();
	await page.getByRole('dialog').getByLabel('Image').fill('traefik/whoami');
	await page.getByRole('dialog').getByRole('button', { name: 'Add service' }).click();
	await expect(guide(page).getByTestId('guide-progress')).toHaveText('2 of 4');

	// its next button opens the app's variables, with the guide still in sight beside them
	await page.getByRole('button', { name: 'Close panel' }).click();
	await guide(page).getByRole('button', { name: 'Open variables' }).click();
	const panel = page.getByTestId('service-panel');
	await expect(panel).toContainText('whoami');
	await expect(panel.getByRole('tab', { name: 'Variables' })).toHaveAttribute(
		'aria-selected',
		'true'
	);
	await expect.poll(() => besidePanel(page)).toBe(true);

	await page.getByLabel('New variable key').fill('DATABASE_URL');
	await page.getByLabel('New variable value').fill('${{Postgres.DATABASE_URL}}');
	await panel.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(guide(page).getByTestId('guide-progress')).toHaveText('3 of 4');

	// it's saved with the project, and isn't a change to deploy
	await expect(page.getByTestId('changes-bar')).toContainText('Apply 2 changes');
	await page.reload();
	await expect(guide(page).getByTestId('guide-progress')).toHaveText('3 of 4');

	await guide(page).getByRole('button', { name: 'Remove guide' }).click();
	await expect(guide(page)).toBeHidden();
});

test('put a guide on the canvas from the docs, and skip a step', async ({ page }) => {
	await page.goto('/docs/nodes');
	await page.getByTestId('docs-guide').getByRole('button', { name: 'Put on my canvas' }).click();
	await page.getByRole('menuitem', { name: 'Shop' }).click();
	await expect(page).toHaveURL(/\/project\//);
	await expect(guide(page)).toContainText('Add a machine');
	await expect(guide(page)).toBeInViewport({ ratio: 1 });

	const first = step(page, 'Give Tramline a public address');
	await first.getByRole('button', { name: 'Skip' }).click();
	await expect(first).toHaveAttribute('data-done', 'true');
	// the next step opens by itself
	await expect(
		step(page, 'Add the machine').getByRole('button', { name: 'Open Nodes' })
	).toBeVisible();
});
