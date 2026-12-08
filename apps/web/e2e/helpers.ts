import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';
import { controlPlaneState } from './state';

export { expect };

/*
 * Expected flake: Chromium aborts in-flight requests with `net::ERR_NETWORK_CHANGED`
 * when the machine's network configuration changes, and the Docker tests change it
 * constantly (each environment's network, the mesh, the second node). A page that
 * was loading then shows SvelteKit's "500 Internal Error" with nothing in the server
 * log. CI's one retry covers it; a failure trace whose requests end in
 * ERR_NETWORK_CHANGED is this, not a Tramline bug.
 */
export const test = base.extend<{ cspGuard: void; diagnostics: void }>({
	/** Every UI test fails if the browser reports a Content Security Policy violation. */
	cspGuard: [
		async ({ page }, use) => {
			const violations: string[] = [];
			page.on('console', (message) => {
				if (message.type() === 'error' && message.text().includes('Content Security Policy')) {
					violations.push(message.text());
				}
			});
			await use();
			expect(violations, 'CSP violations').toEqual([]);
		},
		{ auto: true }
	],
	/**
	 * When a test fails: what the control plane believed then (deployments, the
	 * containers nodes reported, the nodes, runs going), and the end of each
	 * unfinished deployment's log, in data/e2e-logs, which CI keeps. A deploy stuck
	 * at Deploying can't be explained from the browser or the agent's log alone.
	 */
	diagnostics: [
		// Playwright reads a fixture's dependencies from this pattern; this one has none
		// eslint-disable-next-line no-empty-pattern
		async ({}, use, testInfo) => {
			await use();
			if (testInfo.status === testInfo.expectedStatus) return;
			const name = `${testInfo.titlePath.slice(1).join(' ')} ${testInfo.retry}`
				.replace(/[^\w-]+/g, '-')
				.slice(0, 120);
			const file = path.join(E2E_LOGS, `state-${name}.json`);
			try {
				writeFileSync(
					file,
					JSON.stringify(
						controlPlaneState(
							path.resolve(import.meta.dirname, '../data/e2e.db'),
							path.resolve(import.meta.dirname, '../data/e2e')
						),
						null,
						2
					)
				);
			} catch (error) {
				writeFileSync(file, JSON.stringify({ error: String(error) }));
			}
		},
		{ auto: true }
	]
});

const E2E_LOGS = path.resolve(import.meta.dirname, '../data/e2e-logs');

/** Signs up a fresh user, creates an organization and lands on the dashboard. */
export async function signUp(
	page: Page,
	org = 'E2E Org',
	email = `e2e-${crypto.randomUUID()}@tramline.test`
) {
	await page.goto('/sign-up');
	await page.getByLabel('Name').fill('E2E Tester');
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill('e2e-password-1234');
	await page.getByRole('button', { name: 'Create account' }).click();
	await expect(page).toHaveURL(/\/onboarding$/);
	await page.getByLabel('Organization name').fill(org);
	await page.getByRole('button', { name: 'Create organization' }).click();
	await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
}

/** The one install admin e2e runs share: claiming an install only works once. */
const INSTALL_ADMIN = { email: 'install-admin@tramline.test', password: 'e2e-password-1234' };

/**
 * Signs in as the install admin, creating that account and claiming the
 * install with the server's setup token the first time. Safe to call from
 * tests running in parallel: whoever loses a race just signs in.
 */
/**
 * Opens the account menu and clicks `item`. Right after a navigation the
 * button can be clicked before the page has hydrated, when it does nothing,
 * so the click is retried until the menu is really open.
 */
export async function openAccountMenu(page: Page, item: string) {
	const menuItem = page.getByRole('menuitem', { name: item });
	await expect(async () => {
		if (!(await menuItem.isVisible())) {
			await page.getByRole('button', { name: 'Account menu' }).click({ timeout: 1_000 });
		}
		await expect(menuItem).toBeVisible({ timeout: 1_000 });
	}).toPass({ timeout: 15_000 });
	await menuItem.click();
}

export async function becomeInstallAdmin(page: Page) {
	const signIn = async () => {
		await page.goto('/sign-in');
		await page.getByLabel('Email').fill(INSTALL_ADMIN.email);
		await page.getByLabel('Password').fill(INSTALL_ADMIN.password);
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();
		return page
			.waitForURL((url) => !url.pathname.startsWith('/sign-in'), { timeout: 5_000 })
			.then(() => true)
			.catch(() => false);
	};
	if (!(await signIn())) {
		await page.goto('/sign-up');
		await page.getByLabel('Name').fill('Install Admin');
		await page.getByLabel('Email').fill(INSTALL_ADMIN.email);
		await page.getByLabel('Password').fill(INSTALL_ADMIN.password);
		await page.getByRole('button', { name: 'Create account' }).click();
		const created = await page
			.waitForURL(/\/onboarding$/, { timeout: 5_000 })
			.then(() => true)
			.catch(() => false);
		if (created) {
			await page.getByLabel('Organization name').fill('Install Admin Org');
			await page.getByRole('button', { name: 'Create organization' }).click();
			await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
		} else {
			// another test created the account first
			expect(await signIn()).toBe(true);
		}
	}
	await page.goto('/nodes');
	if (await page.getByTestId('claim-install').isVisible()) {
		const token = readFileSync(
			path.resolve(import.meta.dirname, '../data/e2e/setup-token'),
			'utf8'
		);
		await page.getByLabel('Setup token').fill(token.trim());
		await page.getByRole('button', { name: 'Claim' }).click();
	}
	await expect(page.getByTestId('nodes-add-button')).toBeVisible();
}

/**
 * Opens a compute account's provider group in the inspector. Svelte Flow
 * counts a click on a node that moves under the pointer (the canvas settling
 * after a change) as a drag, which selects nothing, so this clicks again
 * until the account's own inspector is open.
 */
export async function openProviderInspector(page: Page, account: string) {
	const group = page.locator(`[data-testid="provider-group-node"][data-account="${account}"]`);
	const id = await group.getAttribute('data-id');
	expect(id, `${account}'s group says which account it is`).toBeTruthy();
	const inspector = page.locator(
		`[data-testid="node-inspector"][data-kind="provider"][data-id="${id}"]`
	);
	await expect(async () => {
		if (!(await inspector.isVisible())) {
			await group.click({ position: { x: 80, y: 28 }, timeout: 2_000 });
		}
		await expect(inspector).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 20_000 });
	return inspector;
}

/** Opens the /nodes Add palette and clicks the LAN/direct escape hatch when the tunnel gate is active. */
export async function openNodesAddMenu(page: Page) {
	await page.getByTestId('nodes-add-button').click();
	const bypass = page.getByRole('option', {
		name: /Running on a LAN or already have a public URL/
	});
	if (await bypass.isVisible()) {
		await bypass.click();
	}
}

/** Creates a project from the dashboard and opens its canvas. */
export async function createProject(page: Page, name: string) {
	await page.getByRole('button', { name: 'New project' }).click();
	await page.getByLabel('Name').fill(name);
	await page.getByRole('button', { name: 'Create project' }).click();
	await page.getByTestId('project-card').filter({ hasText: name }).getByRole('link').click();
	await expect(page).toHaveTitle(`${name} · Tramline`);
	await expect(page.getByTestId('environment-switcher')).toContainText('production');
}

/**
 * GET through the ingress with the service's hostname. Each deploy reloads
 * Caddy, which closes idle keep-alive connections; like a browser, retry a
 * reset connection instead of failing. Returns status 0 if it never connects.
 */
export async function viaIngress(request: APIRequestContext, port: number, host: string) {
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await request.get(`http://127.0.0.1:${port}/`, { headers: { host } });
			return { status: response.status(), text: await response.text() };
		} catch (error) {
			if (attempt >= 3) return { status: 0, text: String(error) };
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}
}

/** The id of the environment the canvas shows, for scoping Docker lookups to this test. */
export async function currentEnvironment(page: Page) {
	const projectId = new URL(page.url()).pathname.split('/').at(-1)!;
	const response = await page.request.get(`/api/v1/environments?projectId=${projectId}`);
	const environments = (await response.json()) as { id: string; name: string }[];
	return environments.find((env) => env.name === 'production')!.id;
}

/**
 * Runs a command in the container of a deployment of `image` in an
 * environment (tests share the e2e node), to read and change data the way an
 * app would.
 */
export function execIn(environmentId: string, image: string, command: string) {
	const db = new Database(path.resolve(import.meta.dirname, '../data/e2e.db'), { readonly: true });
	const node = db.prepare("select id from node where name = 'local'").get() as { id: string };
	db.close();
	// matches by image, however the container referred to it (scanned images run by digest)
	const names = execFileSync(
		'docker',
		[
			'ps',
			'--filter',
			`label=tramline.node=${node.id}`,
			'--filter',
			'label=tramline.role=workload',
			'--filter',
			`ancestor=${image}`,
			'--filter',
			`network=tl-${environmentId}`,
			'--format',
			'{{.Names}}'
		],
		{ encoding: 'utf8' }
	)
		.trim()
		.split('\n')
		.filter(Boolean);
	if (names.length !== 1) {
		throw new Error(`Expected one running ${image}, found ${names.length}`);
	}
	return execFileSync('docker', ['exec', names[0]!, 'sh', '-c', command], {
		encoding: 'utf8'
	}).trim();
}

/**
 * Every node online, however many there are: the two-node test adds one
 * while other tests run.
 */
// whitespace as rendered: a regex sees the text unnormalised
export const ALL_NODES_ONLINE = /(\d+)\/\1\s+nodes?\s+online/;
