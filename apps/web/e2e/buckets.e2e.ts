import type { Page } from '@playwright/test';
import {
	ALL_NODES_ONLINE,
	createProject,
	currentEnvironment,
	execIn,
	expect,
	signUp,
	test
} from './helpers';

test.skip(process.env.TRAMLINE_E2E_DOCKER !== '1', 'needs Docker: set TRAMLINE_E2E_DOCKER=1');
// three images to pull, then keys to make and load
test.setTimeout(600_000);

/** An S3 client: rclone, configured by its environment, idling on its own control port. */
const CLIENT = 'rclone/rclone:1.76.1';

const node = (page: Page, name: string) =>
	page.getByTestId('service-node').filter({ hasText: name });

async function ok(response: import('@playwright/test').APIResponse) {
	expect(response.ok(), await response.text()).toBe(true);
	return response.json();
}

test('a service writes and reads its bucket with its own key, which another bucket refuses', async ({
	page
}) => {
	await signUp(page);
	await createProject(page, 'Storage');
	await expect(page.getByTestId('node-status')).toHaveText(ALL_NODES_ONLINE, { timeout: 30_000 });
	const env = await currentEnvironment(page);
	const projectId = new URL(page.url()).pathname.split('/').at(-1)!;

	// a bucket from the palette: Garage, on this install's nodes
	await page.keyboard.press('ControlOrMeta+k');
	await page.getByRole('option', { name: 'Bucket' }).click();
	const panel = page.getByTestId('service-panel');
	await expect(panel.getByRole('tab', { name: 'Bucket' })).toBeVisible();
	const all = (await ok(await page.request.get(`/api/v1/services?projectId=${projectId}`))) as {
		id: string;
		name: string;
		kind: string;
	}[];
	const files = all.find((s) => s.kind === 'bucket')!;
	expect(files.name).toBe('Bucket');

	// and a second one, whose bucket the first one's key mustn't reach
	const other = (await ok(
		await page.request.post('/api/v1/services', {
			data: { projectId, kind: 'bucket', name: 'Other' }
		})
	)) as { id: string };
	const client = (await ok(
		await page.request.post('/api/v1/services', {
			data: { projectId, kind: 'image', source: { type: 'image', image: CLIENT }, name: 'Client' }
		})
	)) as { id: string };
	for (const id of [files.id, other.id, client.id]) {
		await ok(
			await page.request.patch(`/api/v1/services/${id}/config?environmentId=${env}`, {
				data: {
					build: { scan: 'off' },
					...(id === client.id
						? { deploy: { args: ['rcd', '--rc-no-auth', '--rc-addr', '127.0.0.1:5572'] } }
						: {})
				}
			})
		);
	}
	await ok(
		await page.request.patch('/api/v1/variables', {
			data: {
				environmentId: env,
				serviceId: client.id,
				set: {
					RCLONE_CONFIG_S3_TYPE: 's3',
					RCLONE_CONFIG_S3_PROVIDER: 'Other',
					RCLONE_CONFIG_S3_ENDPOINT: '${{Bucket.S3_ENDPOINT}}',
					RCLONE_CONFIG_S3_REGION: '${{Bucket.S3_REGION}}',
					RCLONE_CONFIG_S3_FORCE_PATH_STYLE: '${{Bucket.S3_FORCE_PATH_STYLE}}',
					RCLONE_CONFIG_S3_ACCESS_KEY_ID: '${{Bucket.S3_ACCESS_KEY_ID}}',
					RCLONE_CONFIG_S3_SECRET_ACCESS_KEY: '${{Bucket.S3_SECRET_ACCESS_KEY}}',
					// its key may use the bucket, not make one
					RCLONE_CONFIG_S3_NO_CHECK_BUCKET: 'true',
					BUCKET: '${{Bucket.S3_BUCKET}}',
					OTHER_BUCKET: '${{Other.S3_BUCKET}}',
					OTHER_ENDPOINT: '${{Other.S3_ENDPOINT}}'
				},
				unset: []
			}
		})
	);
	await ok(await page.request.post(`/api/v1/environments/${env}/deploy`, { data: {} }));

	// the client waits for its key, then starts with it
	await expect(node(page, 'Bucket')).toContainText('Online', { timeout: 540_000 });
	await expect(node(page, 'Other')).toContainText('Online', { timeout: 120_000 });
	await expect(node(page, 'Client')).toContainText('Online', { timeout: 120_000 });

	// it writes an object and reads it back
	const written = execIn(
		env,
		CLIENT,
		'echo "hello from tramline" | rclone rcat "s3:$BUCKET/hello.txt" && rclone cat "s3:$BUCKET/hello.txt"'
	);
	expect(written).toBe('hello from tramline');
	// its key is a secret only it was given: the other bucket's Garage doesn't know it
	const refused = execIn(
		env,
		CLIENT,
		'rclone lsf "s3:$OTHER_BUCKET" --s3-endpoint "$OTHER_ENDPOINT" --retries 1 --low-level-retries 1 2>&1; echo "exit=$?"'
	);
	expect(refused).toMatch(/exit=[1-9]/);
	expect(refused).toMatch(/403|Forbidden|AccessDenied|InvalidAccessKeyId|No such key/i);
	// nor does its own Garage let it at a bucket it wasn't given
	const elsewhere = execIn(
		env,
		CLIENT,
		'rclone lsf "s3:not-$BUCKET" --retries 1 --low-level-retries 1 2>&1; echo "exit=$?"'
	);
	expect(elsewhere).toMatch(/exit=[1-9]/);

	// the panel shows the bucket, its key and, once counted, the object
	type Info = {
		status: string;
		objects: number | null;
		keys: { service: string; status: string }[];
	};
	const info = async () =>
		(await ok(
			await page.request.get(`/api/v1/services/${files.id}/bucket?environmentId=${env}`)
		)) as Info;
	expect((await info()).keys).toEqual([
		expect.objectContaining({ service: 'Client', status: 'active' })
	]);
	await expect.poll(async () => (await info()).objects, { timeout: 120_000 }).toBe(1);
	await node(page, 'Bucket').click();
	await panel.getByRole('tab', { name: 'Bucket' }).click();
	await expect(panel).toContainText('Ready');
	await expect(panel).toContainText("Garage doesn't encrypt what it stores");

	// the object browser: through the node's agent, with a key of Tramline's own
	await panel.getByRole('tab', { name: 'Objects' }).click();
	const browser = panel.getByTestId('object-browser');
	await expect(browser.getByTestId('object-list')).toContainText('hello.txt', { timeout: 120_000 });
	const download = await page.request.get(
		`/api/v1/services/${files.id}/bucket/objects/download?environmentId=${env}&key=hello.txt`
	);
	expect(download.ok(), await download.text()).toBe(true);
	expect((await download.body()).toString()).toBe('hello from tramline\n');
	await browser.getByTestId('object-upload').setInputFiles({
		name: 'note.txt',
		mimeType: 'text/plain',
		buffer: Buffer.from('from the browser')
	});
	const note = browser
		.getByTestId('object-list')
		.getByRole('listitem')
		.filter({ hasText: 'note.txt' });
	await expect(note).toBeVisible({ timeout: 60_000 });
	// the client reads what the browser put there
	expect(execIn(env, CLIENT, 'rclone cat "s3:$BUCKET/note.txt"')).toBe('from the browser');
	page.once('dialog', (dialog) => void dialog.accept());
	await note.getByRole('button', { name: 'Delete' }).click();
	await expect(note).toHaveCount(0, { timeout: 60_000 });
	await panel.getByRole('tab', { name: 'Bucket' }).click();

	// deleting it needs its name: it holds an object
	// a DELETE needs its origin, like any request a browser would send
	const refusedDelete = await page.request.delete(`/api/v1/services/${files.id}`, {
		headers: { origin: new URL(page.url()).origin }
	});
	expect(refusedDelete.status()).toBe(409);
	// counted again since the browser's upload, or not yet
	expect(await refusedDelete.text()).toMatch(/still has \d+ objects?/);
	await panel.getByRole('tab', { name: 'Settings' }).click();
	await panel.getByRole('button', { name: 'Delete Bucket', exact: true }).click();
	const dialog = page.getByRole('alertdialog');
	const confirm = dialog.getByRole('button', { name: 'Delete bucket' });
	await expect(confirm).toBeDisabled();
	await dialog.getByLabel('Bucket name').fill('Bucket');
	await confirm.click();
	await expect(node(page, 'Bucket')).toHaveCount(0);
});
