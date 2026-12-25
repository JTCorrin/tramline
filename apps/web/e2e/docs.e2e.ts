import { expect, signUp, test } from './helpers';

test.beforeEach(async ({ page }) => {
	await signUp(page);
});

test('read the docs, follow a link and search', async ({ page }) => {
	await page.getByRole('link', { name: 'Docs' }).click();
	await expect(page.getByRole('heading', { name: 'Documentation', level: 1 })).toBeVisible();

	const sidebar = page.getByTestId('docs-sidebar');
	await sidebar.getByRole('link', { name: 'Databases' }).click();
	const article = page.getByTestId('docs-page');
	await expect(article.getByRole('heading', { name: 'Databases', level: 1 })).toBeVisible();
	await expect(sidebar.getByRole('link', { name: 'Databases' })).toHaveAttribute(
		'aria-current',
		'page'
	);

	// a link between Markdown files goes to that page here
	await article.getByRole('link', { name: 'Backups', exact: true }).click();
	await expect(page).toHaveURL(/\/docs\/backups$/);

	// opened directly, a page far down the list is in sight in the sidebar
	await page.goto('/docs/security');
	await expect(sidebar.getByRole('link', { name: 'Security', exact: true })).toBeInViewport();

	// search goes to the heading that matched
	await sidebar.getByLabel('Search the docs').fill('pull request previews');
	await page.getByTestId('docs-results').getByRole('link').first().click();
	await expect(page).toHaveURL(/\/docs\/environments#pull-request-previews$/);
	await expect(article.getByRole('heading', { name: 'Pull request previews' })).toBeInViewport();
});

test('images load, and a page that is not there says so', async ({ page }) => {
	await page.goto('/docs/deploys');
	const image = page.getByTestId('docs-page').getByRole('img').first();
	await image.scrollIntoViewIfNeeded();
	await expect
		.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
		.toBeGreaterThan(0);
	const missing = await page.goto('/docs/nope');
	expect(missing!.status()).toBe(404);
});
