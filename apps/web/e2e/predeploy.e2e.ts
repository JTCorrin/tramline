import { ALL_NODES_ONLINE, createProject, expect, signUp, test } from './helpers';

test.skip(process.env.TRAMLINE_E2E_DOCKER !== '1', 'needs Docker: set TRAMLINE_E2E_DOCKER=1');
test.setTimeout(300_000);

test('a pre-deploy command runs before the deploy, and stops one when it fails', async ({
	page
}) => {
	await signUp(page);
	await createProject(page, 'Migrations');
	await expect(page.getByTestId('node-status')).toHaveText(ALL_NODES_ONLINE, {
		timeout: 30_000
	});

	await page.keyboard.press('ControlOrMeta+k');
	await page.getByRole('option', { name: 'Docker Image' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Image').fill('busybox:1.37.0');
	await dialog.getByRole('button', { name: 'Add service' }).click();

	const panel = page.getByTestId('service-panel');
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await page.getByLabel('Start command').fill('sleep 3600');
	await page.getByLabel('Start command').press('Enter');
	await page.getByLabel('Pre-deploy command').fill('echo "migrating for $TRAMLINE_SERVICE_NAME"');
	await page.getByLabel('Pre-deploy command').press('Enter');
	// not what this test is about, and scans queue behind other tests' on a shared node
	await page.getByRole('combobox', { name: 'Vulnerability scan' }).click();
	await page.getByRole('option', { name: 'Off' }).click();
	await page.getByTestId('changes-bar').getByRole('button', { name: 'Deploy' }).click();

	// the command ran, with the service's variables, then the deploy went live
	const node = page.getByTestId('service-node').filter({ hasText: 'busybox' });
	await expect(node).toContainText('Online', { timeout: 180_000 });
	await panel.getByRole('tab', { name: 'Deployments' }).click();
	const logs = page.getByTestId('deployment-logs');
	await expect(logs).toContainText('Running the pre-deploy command');
	await expect(logs).toContainText('migrating for busybox');
	await expect(logs).toContainText('The pre-deploy command finished');
	await expect(logs).toContainText('Deployment is live');

	// a failing command: that deploy fails, and the one before keeps running
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await page.getByLabel('Pre-deploy command').fill('echo "migration broke" && exit 7');
	await page.getByLabel('Pre-deploy command').press('Enter');
	await page.getByTestId('changes-bar').getByRole('button', { name: 'Deploy' }).click();
	await panel.getByRole('tab', { name: 'Deployments' }).click();
	const deployments = page.getByTestId('deployments').getByRole('listitem');
	await expect(deployments.first()).toContainText('The pre-deploy command failed (exit code 7)', {
		timeout: 120_000
	});
	// the card shows the newest deploy (failed); the one before it is still the live one
	await expect(deployments.nth(1)).toContainText('Online');
});
