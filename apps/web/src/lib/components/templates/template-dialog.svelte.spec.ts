import type { TemplateSummary } from '@tramline/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import TemplateDialog from './template-dialog.svelte';

const service = (key: string, publicPorts: number[] = [], front = false) => ({
	key,
	name: key,
	icon: null,
	image: `${key}:1@sha256:00`,
	publicDomain: false,
	volume: false,
	publicPorts,
	front
});
const template: TemplateSummary = {
	id: 'mail',
	source: 'gallery',
	version: 1,
	name: 'Mail server',
	tagline: 'Email',
	description: 'Email for your domain',
	icon: 'mail',
	tags: [],
	docsUrl: null,
	questions: [],
	services: [service('mail', [25, 993]), service('mail-out', [], true), service('webmail')],
	requests: { memoryMb: 896, cpus: 0.35, diskGb: 2 },
	notes: []
};
const machine = (id: string, name: string) => ({
	id,
	name,
	status: 'online',
	cordoned: false,
	memoryMb: 4096,
	allocatedMemoryMb: 0
});

function setup() {
	const installs: Record<string, unknown>[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			if (request.method === 'POST') {
				installs.push(await request.json());
				return Response.json({
					template: { id: 'mail', version: 1, name: 'Mail server' },
					services: [],
					deployments: [],
					notes: [],
					secrets: []
				});
			}
			return Response.json(
				request.url.includes('/nodes')
					? [machine('node_home', 'cellar'), machine('node_vps', 'vps')]
					: [template]
			);
		})
	);
	render(TemplateDialog, {
		open: true,
		chosen: 'mail',
		project: { id: 'prj_1', environmentId: 'env_1', environmentName: 'production', staged: 0 },
		oninstalled: () => {}
	});
	return installs;
}

const choose = async (label: string, option: string | RegExp) => {
	await page.getByLabelText(label).click();
	await page.getByRole('option', { name: option }).click();
};
const services = () => page.getByTestId('template-services');

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('a template that opens ports', () => {
	it('opens them where it runs, unless another machine is chosen', async () => {
		const installs = setup();
		await expect.element(page.getByLabelText('Ports open on')).toBeDisabled();
		await choose('Run on', /cellar/);
		await expect.element(services()).not.toMatchTextContent('mail-out');
		await page.getByRole('button', { name: 'Add to canvas' }).click();
		await vi.waitFor(() => expect(installs).toHaveLength(1));
		expect(installs[0]).toMatchObject({ node: 'node_home', portsNode: null });
	});

	it('says what runs on the other machine, and sends both', async () => {
		const installs = setup();
		await choose('Run on', /cellar/);
		await choose('Ports open on', 'vps');
		await expect.element(services()).toMatchTextContent('mail-out');
		await expect
			.element(page.getByTestId('template-ports'))
			.toMatchTextContent(
				'People connect to vps, which passes everything on to cellar. The mail-out service runs on vps.'
			);
		await page.getByRole('button', { name: 'Add to canvas' }).click();
		await vi.waitFor(() => expect(installs).toHaveLength(1));
		expect(installs[0]).toMatchObject({ node: 'node_home', portsNode: 'node_vps' });
	});

	it('goes back to one machine when it’s moved to the one in front', async () => {
		setup();
		await choose('Run on', /cellar/);
		await choose('Ports open on', 'vps');
		await choose('Run on', /vps/);
		await expect
			.element(page.getByLabelText('Ports open on'))
			.toMatchTextContent('The same machine');
		await expect.element(services()).not.toMatchTextContent('mail-out');
	});
});
