import type { CustomDomain } from '@tramline/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import CustomDomains from './custom-domains.svelte';

const domain: CustomDomain = {
	id: 'dom_1',
	serviceId: 'svc_1',
	environmentId: 'env_1',
	hostname: 'mail.example.com',
	status: 'verified',
	route: 'direct',
	verification: { name: '_tramline.mail.example.com', value: 'tramline-verify=x' },
	target: null,
	error: null,
	checkedAt: null,
	verifiedAt: null,
	certificate: null
};

function setup(changes: Partial<CustomDomain> = {}, props: object = {}) {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL) =>
			String(input instanceof Request ? input.url : input).includes('/domains')
				? Response.json([{ ...domain, ...changes }])
				: Response.json({ tunnel: null })
		)
	);
	const chosen: (string | null)[] = [];
	render(CustomDomains, {
		serviceId: 'svc_1',
		environmentId: 'env_1',
		version: 0,
		hasPort: false,
		opensPorts: true,
		oncertificate: (host: string | null) => chosen.push(host),
		...props
	});
	return chosen;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

const toggle = () => page.getByLabelText('Give the service its certificate');

describe("a domain's certificate", () => {
	it('is offered to a service that opens ports, which needs no port for websites', async () => {
		const chosen = setup();
		await expect.element(page.getByText('only for its certificate')).toBeVisible();
		await toggle().click();
		expect(chosen).toEqual(['mail.example.com']);
	});

	it('is not offered to a service that has no use for it', async () => {
		setup({}, { opensPorts: false });
		await expect.element(page.getByText('mail.example.com')).toBeVisible();
		await expect.element(page.getByText('needs a port first')).toBeVisible();
		await expect.element(toggle()).not.toBeInTheDocument();
	});

	it('says what it is waiting for, and can be turned off', async () => {
		const chosen = setup(
			{ certificate: { expiresAt: null, node: { name: 'vps', edge: false } } },
			{ certificate: 'mail.example.com' }
		);
		await expect
			.element(page.getByTestId('domain-certificate'))
			.toMatchTextContent('vps has to be an edge node');
		await toggle().click();
		expect(chosen).toEqual([null]);
	});

	it('only keeps looking for one that can come: the domain has to be proven first', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const certificate = { expiresAt: null, node: { name: 'vps', edge: true } };
		const looks = () =>
			vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/domains')).length;
		try {
			setup({ status: 'pending', certificate }, { certificate: 'mail.example.com' });
			await expect.element(toggle()).toBeVisible();
			const first = looks();
			await vi.advanceTimersByTimeAsync(20_000);
			expect(looks()).toBe(first);
		} finally {
			vi.useRealTimers();
		}
	});

	it('says how long it has one for', async () => {
		setup(
			{ certificate: { expiresAt: '2027-03-01T12:00:00.000Z', node: { name: 'vps', edge: true } } },
			{ certificate: 'mail.example.com' }
		);
		await expect
			.element(page.getByTestId('domain-certificate'))
			.toMatchTextContent('It has a certificate until');
	});
});
