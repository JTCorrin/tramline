import { becomeInstallAdmin, expect, test } from './helpers';

test('fresh install guides through Public Access Tunnel then unlocks providers in grouped containers', async ({
	page
}) => {
	let mockedTunnel: {
		provider: 'cloudflare';
		hostname: string;
		zoneName: string;
		originUrl: string;
		nodeId: string | null;
		nodeName: string | null;
		status: 'healthy';
		connectorProblem: null;
		createdAt: string;
	} | null = null;

	// Isolate from compute accounts created by concurrent Playwright workers on the shared DB
	const ownedAccounts = new Set<string>();
	await page.route('**/api/v1/adapter-accounts', async (route) => {
		if (route.request().method() === 'GET') {
			const res = await route.fetch();
			const list = (await res.json()) as { id: string }[];
			await route.fulfill({
				response: res,
				body: JSON.stringify(list.filter((a) => ownedAccounts.has(a.id)))
			});
			return;
		}
		if (route.request().method() === 'POST') {
			const res = await route.fetch();
			if (res.ok()) {
				const created = (await res.json()) as { id: string };
				ownedAccounts.add(created.id);
				await route.fulfill({ response: res, body: JSON.stringify(created) });
				return;
			}
			await route.fulfill({ response: res });
			return;
		}
		await route.continue();
	});

	// Mock Cloudflare tunnel endpoints so this test never mutates real install public_tunnel state
	await page.route('**/api/v1/public-access', async (route) => {
		if (route.request().method() !== 'GET') return route.continue();
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify(
				mockedTunnel
					? {
							agentUrl: `https://${mockedTunnel.hostname}`,
							source: 'tunnel',
							tunnel: mockedTunnel
						}
					: { agentUrl: null, source: 'browser', tunnel: null }
			)
		});
	});

	await page.route('**/api/v1/public-access/cloudflare/zones', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify([
				{ id: 'zone_1', name: 'example.com', accountId: 'cf_1', accountName: 'Acme' },
				{ id: 'zone_2', name: 'homelab.dev', accountId: 'cf_1', accountName: 'Acme' }
			])
		});
	});

	await page.route('**/api/v1/public-access/tunnel', async (route) => {
		if (route.request().method() === 'POST') {
			const body = route.request().postDataJSON() as {
				zoneId: string;
				subdomain: string;
				originUrl: string;
				nodeId: string | null;
			};
			const zoneName = body.zoneId === 'zone_2' ? 'homelab.dev' : 'example.com';
			const hostname = body.subdomain ? `${body.subdomain}.${zoneName}` : zoneName;
			mockedTunnel = {
				provider: 'cloudflare',
				hostname,
				zoneName,
				originUrl: body.originUrl,
				nodeId: body.nodeId,
				nodeName: body.nodeId ? 'local' : null,
				status: 'healthy',
				connectorProblem: null,
				createdAt: new Date().toISOString()
			};
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({
					agentUrl: `https://${hostname}`,
					source: 'tunnel',
					tunnel: mockedTunnel
				})
			});
			return;
		}
		await route.continue();
	});

	await becomeInstallAdmin(page);

	// Navigate client-side from the dashboard so browser route intercepts apply to +page.ts load
	await page.goto('/');
	await page.getByRole('button', { name: 'Account menu' }).click();
	await page.getByRole('menuitem', { name: 'Nodes' }).click();
	await expect(page).toHaveURL(/\/nodes$/);

	// Fresh install shows only the Tramline Control Plane node + Public Access Tunnel prompt
	await expect(page.getByTestId('control-plane-node')).toBeVisible();
	await expect(page.getByTestId('ghost-setup-tunnel')).toBeVisible();
	await expect(page.getByTestId('tunnel-node')).toHaveCount(0);

	// Opening + Add shows Public Access Tunnel as the primary option (and hides providers until tunnel or bypass)
	await page.getByTestId('nodes-add-button').click();
	await expect(page.getByRole('option', { name: /Public Access Tunnel/ })).toBeVisible();
	await expect(page.getByRole('option', { name: /Proxmox VE/ })).toHaveCount(0);

	// Step 1: Cloudflare API token -> Step 2: Domain dropdown -> Create tunnel
	await page.getByRole('option', { name: /Public Access Tunnel/ }).click();
	const tunnelDialog = page.getByTestId('tunnel-setup-dialog');
	await expect(tunnelDialog).toBeVisible();
	await tunnelDialog.getByLabel('Cloudflare API token').fill('cf_test_token_1234567890abcdef');
	await tunnelDialog.getByRole('button', { name: 'Next' }).click();

	await tunnelDialog.getByRole('combobox', { name: 'Domain' }).click();
	await page.getByRole('option', { name: 'homelab.dev' }).click();
	await tunnelDialog.getByRole('button', { name: 'Create tunnel' }).click();

	// Control Plane -> Public Access Tunnel link appears, and Add now unlocks compute providers
	const tunnelNode = page.getByTestId('tunnel-node');
	await expect(tunnelNode).toBeVisible();
	await expect(tunnelNode).toContainText('tramline.homelab.dev');
	await expect(tunnelNode).toContainText('Connected');
	await expect(page.locator('.svelte-flow__edge')).toHaveCount(2); // cp->tunnel and tunnel->ghost

	await tunnelNode.getByTestId('tunnel-add').click();
	await expect(page.getByRole('option', { name: /Proxmox VE/ })).toBeVisible();
	await expect(page.getByRole('option', { name: /Amazon Web Services/ })).toBeVisible();
	await expect(page.getByRole('option', { name: /Microsoft Azure/ })).toBeVisible();

	// Connect Fake cloud provider -> renders as a Provider Group container linked from the tunnel
	await page.getByRole('option', { name: /Fake cloud/ }).click();
	const providerDialog = page.getByTestId('provider-dialog');
	await providerDialog.getByLabel('Account name').fill('Canvas Cluster');
	await providerDialog.getByLabel('API token').fill('fake-token');
	await providerDialog.getByRole('button', { name: 'Connect', exact: true }).click();

	const group = page.locator('[data-testid="provider-group-node"][data-account="Canvas Cluster"]');
	await expect(group).toBeVisible();
	await expect(group).toContainText('Fake cloud · 0 nodes');

	// Switch to List view and back to Canvas view cleanly
	const toggle = page.getByTestId('nodes-view-toggle');
	await toggle.getByRole('button', { name: 'List' }).click();
	await expect(page.getByTestId('nodes-list-view')).toBeVisible();
	await expect(page.getByTestId('compute-accounts')).toContainText('Canvas Cluster');
	await toggle.getByRole('button', { name: 'Canvas' }).click();
	await expect(group).toBeVisible();

	// Clean up the created provider account
	await group.click({ position: { x: 80, y: 28 } });
	const inspector = page.getByTestId('node-inspector');
	await inspector.getByRole('tab', { name: 'Settings' }).click();
	await inspector.getByRole('button', { name: 'Remove' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
	await expect(group).toHaveCount(0);
});
