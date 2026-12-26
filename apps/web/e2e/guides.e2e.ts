import type { Page } from '@playwright/test';
import { becomeInstallAdmin, createProject, expect, signUp, test } from './helpers';

const guide = (page: Page) => page.getByTestId('guide-node');
const step = (page: Page, title: string) =>
	guide(page).getByTestId('guide-step').filter({ hasText: title });

/** Whether the whole guide can be seen next to the open service panel. */
async function besidePanel(page: Page) {
	const card = await guide(page).boundingBox();
	const panel = await page.getByTestId('service-panel').boundingBox();
	return card!.x >= 0 && card!.x + card!.width <= panel!.x;
}

test('find a guide by what you want to do, and follow it on the canvas', async ({ page }) => {
	await signUp(page);
	await createProject(page, 'Shop');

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
	await signUp(page);
	await createProject(page, 'Shop');

	await page.goto('/docs/deploys');
	await page.getByTestId('docs-guide').getByRole('button', { name: 'Put on my canvas' }).click();
	await page.getByRole('menuitem', { name: 'Shop' }).click();
	await expect(page).toHaveURL(/\/project\//);
	await expect(guide(page)).toContainText('Deploy an app from GitHub');
	await expect(guide(page)).toBeInViewport({ ratio: 1 });

	const first = step(page, 'Connect GitHub');
	await first.getByRole('button', { name: 'Skip' }).click();
	await expect(first).toHaveAttribute('data-done', 'true');
	// the next step opens by itself
	await expect(
		step(page, 'Add your repository').getByRole('button', { name: 'Add a repository' })
	).toBeVisible();

	// a guide for the machines is no use to someone who can't change them
	await page.goto('/docs/adapters/vultr');
	await expect(page.getByTestId('docs-page')).toContainText('Vultr');
	await expect(page.getByTestId('docs-guide')).toBeHidden();
});

test('an install admin follows a provider’s guide on the Nodes canvas', async ({ page }) => {
	await becomeInstallAdmin(page);
	// the canvas is shared with the other tests' admin, so this one looks only at its own guide
	const vultr = page.getByRole('group', { name: 'Guide: Add a machine on Vultr' });
	const part = (title: string) => vultr.getByTestId('guide-step').filter({ hasText: title });

	await page.goto('/docs/adapters/vultr');
	await page
		.getByTestId('docs-guide')
		.getByRole('button', { name: 'Put on the Nodes canvas' })
		.click();
	await expect(page).toHaveURL(/\/nodes$/);
	await expect(vultr).toBeInViewport({ ratio: 1 });

	// done at the provider, so the step links to how, and is ticked by hand
	const key = part('Create an API key');
	await expect(key.getByRole('link', { name: 'Show me how' })).toHaveAttribute(
		'href',
		'/docs/adapters/vultr#an-api-key'
	);
	await key.getByRole('button', { name: 'Mark as done' }).click();
	await expect(key).toHaveAttribute('data-done', 'true');
	await part('Give Tramline a public address').getByRole('button', { name: 'Skip' }).click();

	// its button opens the form for that provider
	await vultr.getByRole('button', { name: 'Connect Vultr' }).click();
	const dialog = page.getByTestId('provider-dialog');
	await expect(dialog.getByRole('heading', { name: 'Connect Vultr' })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();

	// what was ticked is kept, and the guide goes away when it's removed
	await page.reload();
	await expect(vultr.getByTestId('guide-progress')).toHaveText('2 of 5');
	await vultr.getByRole('button', { name: 'Remove guide' }).click();
	await expect(vultr).toBeHidden();
});

test('machines’ guides are found by searching, on Nodes and in a project', async ({ page }) => {
	await becomeInstallAdmin(page);
	const lambda = page.getByRole('group', { name: 'Guide: Add a machine on Lambda' });
	const results = page.getByTestId('guide-results');

	// the picker offers a few, or one topic's, or what matches
	await page.getByTestId('nodes-add-button').click();
	await page.getByRole('option', { name: 'Guide…' }).click();
	await expect(results.getByRole('option').first()).toBeVisible();
	expect(await results.getByRole('option').count()).toBeLessThanOrEqual(3);
	await page.getByRole('button', { name: 'Providers' }).click();
	await expect(results.getByRole('option')).toHaveCount(10);
	await page.getByPlaceholder('What do you want to do?').fill('gpu');
	await results.getByRole('option', { name: 'Add a machine on Lambda' }).click();
	await expect(lambda).toBeInViewport({ ratio: 1 });
	await lambda.getByRole('button', { name: 'Remove guide' }).click();
	await expect(lambda).toBeHidden();

	// from a project, picking it goes to the canvas it belongs on
	await page.goto('/');
	const project = `Guides ${crypto.randomUUID().slice(0, 8)}`;
	await createProject(page, project);
	await page.getByRole('button', { name: 'Show me how' }).click();
	await page.getByPlaceholder('What do you want to do?').fill('gpu');
	const option = results.getByRole('option', { name: 'Add a machine on Lambda' });
	await expect(option).toContainText('Opens in Nodes');
	await option.click();
	await expect(page).toHaveURL(/\/nodes$/);
	await expect(lambda).toBeInViewport({ ratio: 1 });
	await lambda.getByRole('button', { name: 'Remove guide' }).click();
	await expect(lambda).toBeHidden();
});

test('the mail server guide opens its template, which says what it opens and wants a machine', async ({
	page
}) => {
	await signUp(page);
	await createProject(page, 'Mail');
	await page.goto('/docs/mail');
	await page.getByTestId('docs-guide').getByRole('button', { name: 'Put on my canvas' }).click();
	await page.getByRole('menuitem', { name: 'Mail' }).click();
	await expect(guide(page)).toContainText('Run a mail server');
	await guide(page).getByRole('button', { name: 'Open the template' }).click();

	const dialog = page.getByTestId('template-dialog');
	await expect(dialog.getByTestId('template-ports')).toContainText('25, 465, 587, 993');
	await dialog.getByLabel('Mail server’s name').fill('mail.example.com');
	await dialog.getByLabel('First email address').fill('ann@example.com');
	await expect(dialog.getByLabel('Run on')).toContainText('Choose a machine');
	await expect(dialog.getByRole('button', { name: 'Add to canvas' })).toBeDisabled();
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/mail-template.png` });
});
