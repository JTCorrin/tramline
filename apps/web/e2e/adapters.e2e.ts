import {
	becomeInstallAdmin,
	createProject,
	expect,
	openNodesAddMenu,
	openProviderInspector,
	test
} from './helpers';

// the e2e server offers the in-memory fake adapter (TRAMLINE_FAKE_ADAPTER=1)
test('connect a compute account, test it, and create a machine with it', async ({ page }) => {
	await becomeInstallAdmin(page);
	await openNodesAddMenu(page);
	await page.getByRole('option', { name: /Fake cloud/ }).click();

	const dialog = page.getByTestId('provider-dialog');
	await dialog.getByLabel('Account name').fill('Fake lab');
	// the form is generated from the adapter's credentials schema
	await dialog.getByLabel('API token').fill('wrong-token');
	await dialog.getByRole('button', { name: 'Connect', exact: true }).click();

	const group = page.locator('[data-testid="provider-group-node"][data-account="Fake lab"]');
	await expect(group).toContainText('Fake cloud · 0 nodes');

	// open provider inspector -> Settings -> test connection
	const inspector = page.getByTestId('node-inspector');
	await openProviderInspector(page, 'Fake lab');
	await inspector.getByRole('tab', { name: 'Settings' }).click();
	await inspector.getByRole('button', { name: 'Test connection' }).click();
	await expect(page.getByText('Fake lab: The API token was rejected')).toBeVisible();

	// the saved token is never shown; a new one replaces it
	await inspector.getByRole('button', { name: 'Edit' }).click();
	await expect(dialog.getByLabel('API token')).toHaveValue('');
	await dialog.getByLabel('API token').fill('fake-token');
	await dialog.getByRole('button', { name: 'Save' }).click();
	await inspector.getByRole('button', { name: 'Test connection' }).click();
	await expect(page.getByText('Fake lab: connected')).toBeVisible();

	// a new machine on the account, with a GPU size, provisioned from the provider group
	await page.reload();
	await expect(group).toBeVisible();
	await group.getByTestId('provider-add-machine').click();
	const provision = page.getByTestId('provision-machine-dialog');
	await provision.getByLabel('Name').fill('gpu-e2e');
	await expect(provision.getByRole('combobox', { name: 'Region' })).toHaveText('Fake Region 1');
	await provision.getByRole('combobox', { name: 'Size' }).click();
	await page.getByRole('option', { name: /GPU · 8 vCPU · 64 GB · 1× NVIDIA L4/ }).click();
	// a GPU machine says what it costs before it's made
	await provision.getByRole('button', { name: 'Create machine' }).click();
	const confirm = page.getByRole('alertdialog');
	await expect(confirm).toContainText('costs $0.80 an hour (about $584 a month)');
	await confirm.getByRole('button', { name: 'Create machine' }).click();

	const pending = page.locator('[data-testid="provisioning-canvas-node"][data-node="gpu-e2e"]');
	await expect(pending).toContainText('Waiting to enroll');
	await expect(pending).toContainText('Fake lab · gpu');

	// an account with machines can't be removed; destroying the machine frees it
	await openProviderInspector(page, 'Fake lab');
	await inspector.getByRole('tab', { name: 'Settings' }).click();
	await inspector.getByRole('button', { name: 'Remove' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
	await expect(page.getByText('Fake lab still has 1 node')).toBeVisible();

	await pending.click();
	await inspector.getByRole('button', { name: 'Destroy' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Destroy' }).click();
	await expect(pending).toHaveCount(0);

	await openProviderInspector(page, 'Fake lab');
	await inspector.getByRole('tab', { name: 'Settings' }).click();
	await inspector.getByRole('button', { name: 'Remove' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
	await expect(group).toHaveCount(0);
});

test('the Proxmox form asks for what a cloud-init template clone needs', async ({ page }) => {
	await becomeInstallAdmin(page);
	await openNodesAddMenu(page);
	await page.getByRole('option', { name: /Proxmox VE/ }).click();

	const dialog = page.getByTestId('provider-dialog');
	for (const label of [
		'Proxmox URL',
		'API token ID',
		'API token secret',
		'Certificate fingerprint',
		'CA certificate',
		'Template VM ID'
	]) {
		await expect(dialog.getByLabel(label, { exact: true })).toBeVisible();
	}
	await expect(dialog.getByLabel('API token secret')).toHaveAttribute('type', 'password');
	await dialog.getByRole('button', { name: 'Cancel' }).click();
});

test('a cloud-init seed answers without a session, and only with a valid ID', async ({
	request
}) => {
	const res = await request.get('/api/agent/v1/seed/not-a-real-seed/user-data');
	expect(res.status()).toBe(404);
	expect(res.headers()['content-type']).toContain('text/plain');
});

test('compare where a workload could run, then create the cheapest machine for it', async ({
	page
}) => {
	await becomeInstallAdmin(page);
	const connected = await page.request.post('/api/v1/adapter-accounts', {
		data: {
			adapter: 'fake',
			name: 'Fake prices',
			credentials: { apiToken: 'fake-token', project: 'prices' }
		}
	});
	expect(connected.ok(), await connected.text()).toBe(true);
	await page.reload();

	await page.getByTestId('compare-prices-button').click();
	const compare = page.getByTestId('compare-prices');
	await compare.getByLabel('GPUs').fill('1');
	await compare.getByRole('combobox', { name: 'Account' }).click();
	await page.getByRole('option', { name: 'Fake prices' }).click();
	await compare.getByRole('combobox', { name: 'Region' }).click();
	await page.getByRole('option', { name: 'Fake Region 1' }).click();
	await compare.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(compare.getByTestId('compared-regions')).toContainText('Fake prices · fake-1');

	// only the GPU size fits, at its monthly price; no node has a GPU free
	const offers = compare.getByTestId('placement-offer');
	await expect(offers).toHaveCount(1);
	await expect(offers.first()).toContainText('GPU');
	await expect(offers.first().getByTestId('placement-monthly')).toHaveText('$584/mo');
	await expect(compare.getByTestId('placement-existing')).toHaveCount(0);

	// without the GPU the small size is cheapest, and cheaper still at spot prices; its 4 GB
	// leaves about 3.6 GB once the system's share is kept back, so ask for 3
	await compare.getByLabel('GPUs').fill('0');
	await compare.getByLabel('Memory (GB)').fill('3');
	await compare.getByRole('button', { name: 'Compare' }).click();
	await expect(offers.first()).toContainText('Small');
	await expect(offers.first().getByTestId('placement-monthly')).toHaveText('$7.30/mo');
	await compare.getByRole('switch', { name: 'Spot prices' }).click();
	await compare.getByRole('button', { name: 'Compare' }).click();
	await expect(offers.first().getByTestId('placement-monthly')).toContainText('$2.92/mo');
	// 100 GB out a month at the fake provider's $0.01/GB
	await compare.getByLabel('Traffic out (GB/mo)').fill('100');
	await compare.getByRole('button', { name: 'Compare' }).click();
	await expect(offers.first().getByTestId('placement-monthly')).toContainText(
		/\$3\.92\/mo\s*incl\. \$1\.00 traffic/
	);

	// one click (and a name) creates it, after saying what it costs
	await offers.first().getByRole('button', { name: 'Create node' }).click();
	await compare.getByLabel('Node name').fill('cheap-e2e');
	await compare.getByRole('button', { name: 'Create', exact: true }).click();
	const confirm = page.getByRole('alertdialog');
	await expect(confirm).toContainText('about $2.92 a month');
	await expect(confirm).toContainText('Traffic out is extra: about $1.00 for 100 GB');
	await confirm.getByRole('button', { name: 'Create node' }).click();

	const pending = page.locator('[data-testid="provisioning-canvas-node"][data-node="cheap-e2e"]');
	await expect(pending).toContainText('Fake prices · small');

	// tidy up: the machine, then the account
	await pending.click();
	const inspector = page.getByTestId('node-inspector');
	await inspector.getByRole('button', { name: 'Destroy' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Destroy' }).click();
	await expect(pending).toHaveCount(0);

	const group = page.locator('[data-testid="provider-group-node"][data-account="Fake prices"]');
	await openProviderInspector(page, 'Fake prices');
	await inspector.getByRole('tab', { name: 'Settings' }).click();
	await inspector.getByRole('button', { name: 'Remove' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
	await expect(group).toHaveCount(0);
});

test("an install admin puts a bucket on a compute account's storage, in a region it offers", async ({
	page
}) => {
	await becomeInstallAdmin(page);
	const origin = new URL(page.url()).origin;
	const connected = await page.request.post('/api/v1/adapter-accounts', {
		data: {
			adapter: 'fake',
			name: 'Fake buckets',
			credentials: { apiToken: 'fake-token', project: 'buckets' }
		},
		headers: { origin }
	});
	expect(connected.ok(), await connected.text()).toBe(true);
	const account = (await connected.json()) as { id: string };

	await page.goto('/');
	await createProject(page, 'Bucket places');
	await page.locator('.svelte-flow__pane').click({ button: 'right', position: { x: 200, y: 200 } });
	await page.getByRole('menuitem', { name: 'Bucket' }).click();
	const dialog = page.getByTestId('bucket-dialog');
	await expect(dialog).toContainText('Self-hosted, on one of your nodes');
	await dialog.getByRole('combobox', { name: 'Where it lives' }).click();
	await page.getByRole('option', { name: 'Fake buckets · Fake cloud' }).click();
	await expect(dialog.getByTestId('bucket-key-scope')).toContainText(
		'a key of its own, which reaches this bucket only'
	);
	await expect(dialog.getByRole('combobox', { name: 'Region' })).toHaveText('Fake Region 1');
	await dialog.getByRole('button', { name: 'Add bucket' }).click();

	const bucket = page.getByTestId('service-node').filter({ hasText: 'Bucket' });
	await expect(bucket).toBeVisible();
	// nothing runs on a node for it: the provider keeps it
	await expect(bucket).not.toContainText('garage');
	const panel = page.getByTestId('service-panel');
	await panel.getByRole('tab', { name: 'Bucket' }).click();
	await expect(panel).toContainText('Fake buckets (fake), fake-1');
	await expect(panel.getByTestId('bucket-key-scope')).toHaveText(
		'Each service has a key of its own, which reaches this bucket only.'
	);
	await expect(panel).toContainText('The provider encrypts every object it stores');

	// tidy up: the bucket, then the account
	await bucket.click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Delete service' }).click();
	const remove = page.getByRole('alertdialog');
	await remove.getByLabel('Bucket name').fill('Bucket');
	await remove.getByRole('button', { name: 'Delete bucket' }).click();
	await expect(bucket).toHaveCount(0);
	const removed = await page.request.delete(`/api/v1/adapter-accounts/${account.id}`, {
		headers: { origin }
	});
	expect(removed.ok(), await removed.text()).toBe(true);
});

// the e2e server's fake machines named boots-… enroll themselves, as a booted machine would
test("restart a machine its provider made, and see it restarting until it's back", async ({
	page
}) => {
	await becomeInstallAdmin(page);
	const origin = { origin: new URL(page.url()).origin };
	const connected = await page.request.post('/api/v1/adapter-accounts', {
		headers: origin,
		data: {
			adapter: 'fake',
			name: 'Restart lab',
			credentials: { apiToken: 'fake-token', project: 'restart' }
		}
	});
	expect(connected.ok(), await connected.text()).toBe(true);
	const account = (await connected.json()) as { id: string };
	// cordoned, so other tests' deployments never land on it
	const made = await page.request.post('/api/v1/nodes/provision', {
		headers: origin,
		data: {
			account: account.id,
			name: 'boots-restart',
			region: 'fake-1',
			offer: 'small',
			cordoned: true
		}
	});
	expect(made.ok(), await made.text()).toBe(true);

	let nodeId = '';
	await expect
		.poll(async () => {
			const list = (await (await page.request.get('/api/v1/nodes')).json()) as {
				id: string;
				name: string;
				restart: string;
			}[];
			const found = list.find((n) => n.name === 'boots-restart');
			nodeId = found?.id ?? '';
			return found?.restart;
		})
		.toBe('managed');

	try {
		await page.reload();
		await page.locator('[data-testid="machine-node"][data-node="boots-restart"]').click();
		const inspector = page.getByTestId('node-inspector');
		await inspector.getByRole('button', { name: 'Restart', exact: true }).click();
		const confirm = page.getByRole('alertdialog');
		await expect(confirm).toContainText('Its services are down for a minute or two');
		await confirm.getByRole('button', { name: 'Restart' }).click();

		await expect(inspector.getByTestId('node-restarting')).toBeVisible();
		await expect(inspector.getByTestId('machine-action')).toContainText(
			/Asking Restart lab to restart the machine|Restarting: waiting for boots-restart to come back/
		);
		await expect(inspector.getByRole('button', { name: 'Restart', exact: true })).toBeDisabled();
		// one restart at a time
		const again = await page.request.post(`/api/v1/nodes/${nodeId}/restart`, { headers: origin });
		expect(again.status()).toBe(409);
		expect(await again.text()).toContain('boots-restart is already restarting');
	} finally {
		const removed = await page.request.delete(`/api/v1/nodes/${nodeId}`, { headers: origin });
		expect(removed.ok(), await removed.text()).toBe(true);
		await page.request.delete(`/api/v1/adapter-accounts/${account.id}`, { headers: origin });
	}
});

test('change the size of a machine its provider made, with what it costs and what to expect', async ({
	page
}) => {
	await becomeInstallAdmin(page);
	const origin = { origin: new URL(page.url()).origin };
	const connected = await page.request.post('/api/v1/adapter-accounts', {
		headers: origin,
		data: {
			adapter: 'fake',
			name: 'Resize lab',
			credentials: { apiToken: 'fake-token', project: 'resize' }
		}
	});
	expect(connected.ok(), await connected.text()).toBe(true);
	const account = (await connected.json()) as { id: string };
	const made = await page.request.post('/api/v1/nodes/provision', {
		headers: origin,
		data: {
			account: account.id,
			name: 'boots-resize',
			region: 'fake-1',
			offer: 'small',
			cordoned: true
		}
	});
	expect(made.ok(), await made.text()).toBe(true);

	let nodeId = '';
	await expect
		.poll(async () => {
			const list = (await (await page.request.get('/api/v1/nodes')).json()) as {
				id: string;
				name: string;
				resize: string;
			}[];
			const found = list.find((n) => n.name === 'boots-resize');
			nodeId = found?.id ?? '';
			return found?.resize;
		})
		.toBe('managed');

	try {
		await page.reload();
		await page.locator('[data-testid="machine-node"][data-node="boots-resize"]').click();
		const inspector = page.getByTestId('node-inspector');
		await inspector.getByRole('button', { name: 'Change size' }).click();
		const dialog = page.getByTestId('resize-machine-dialog');
		await expect(dialog.getByTestId('resize-current')).toContainText('Small · 2 vCPU');
		await dialog.getByRole('combobox', { name: 'New size' }).click();
		// a GPU size needs a machine of its own
		const gpu = page.getByRole('option', { name: /GPU · 8 vCPU/ });
		await expect(gpu).toHaveAttribute('data-disabled', '');
		await expect(gpu).toContainText('GPU sizes need a machine made for them');
		await page.getByRole('option', { name: /Medium · 4 vCPU/ }).click();
		const warnings = dialog.getByTestId('resize-warnings');
		await expect(warnings).toContainText('stops while its size changes');
		await expect(warnings).toContainText('may give it a new public IP');
		await expect(warnings).toContainText('It costs $15/mo instead of $7.30/mo');
		await dialog.getByRole('button', { name: 'Change size' }).click();

		await expect(dialog).toBeHidden();
		await expect(inspector.getByTestId('node-restarting')).toHaveText('Changing size');
		await expect(inspector.getByTestId('machine-action')).toContainText(
			/to medium|Now medium: waiting for boots-resize to come back/
		);
		await expect
			.poll(async () => {
				const list = (await (await page.request.get('/api/v1/nodes')).json()) as {
					id: string;
					machineAction: { state: string } | null;
				}[];
				return list.find((n) => n.id === nodeId)?.machineAction?.state;
			})
			.toBe('waiting');
		const again = await page.request.post(`/api/v1/nodes/${nodeId}/resize`, {
			headers: origin,
			data: { offer: 'small' }
		});
		expect(again.status()).toBe(409);
	} finally {
		const removed = await page.request.delete(`/api/v1/nodes/${nodeId}`, { headers: origin });
		expect(removed.ok(), await removed.text()).toBe(true);
		await page.request.delete(`/api/v1/adapter-accounts/${account.id}`, { headers: origin });
	}
});
