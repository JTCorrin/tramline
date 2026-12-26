import type { ChangedMail, MailSettings } from '@tramline/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import Mailboxes from './mailboxes.svelte';

const settings: MailSettings = {
	hostname: 'mail.example.com',
	webmail: null,
	mailboxes: [
		{ address: 'ann@example.com', postmaster: true, staged: null },
		{ address: 'old@example.com', postmaster: false, staged: 'removed' }
	],
	aliases: [{ from: 'info@example.com', to: ['ann@example.com'] }],
	aliasesStaged: false,
	unreadable: ['MAILBOX_X']
};

function setup(answer: Partial<ChangedMail> = {}) {
	const sent: unknown[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method !== 'PATCH') return Response.json(settings);
			sent.push(JSON.parse(String(init.body)));
			return Response.json({ ...settings, password: null, ...answer });
		})
	);
	render(Mailboxes, {
		serviceId: 'svc_1',
		environmentId: 'env_1',
		version: 0,
		track: (request: Promise<ChangedMail>) => request
	});
	return sent;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('the Mailboxes tab', () => {
	it('shows who has one, what waits for a deploy, and what the server skips', async () => {
		setup();
		await expect.element(page.getByTestId('mailbox').first()).toMatchTextContent('postmaster@');
		await expect.element(page.getByText('Removed on deploy')).toBeVisible();
		await expect.element(page.getByText('take effect when you deploy')).toBeVisible();
		await expect.element(page.getByText('MAILBOX_X')).toBeVisible();
		// one that's going has nothing left to change
		await expect.element(page.getByLabelText('Remove old@example.com')).not.toBeInTheDocument();
	});

	it('adds a mailbox, and shows the password it was given once', async () => {
		const generated = 'x'.repeat(20);
		const sent = setup({ password: generated });
		await page.getByLabelText('New address').fill('bob@example.com');
		await page.getByRole('button', { name: 'Add mailbox' }).click();
		await expect.element(page.getByLabelText('Generated password')).toHaveValue(generated);
		expect(sent).toEqual([{ action: 'add', address: 'bob@example.com' }]);
		await expect.element(page.getByLabelText('New address')).toHaveValue('');
		await page.getByRole('button', { name: 'Done' }).click();
		await expect.element(page.getByTestId('new-password')).not.toBeInTheDocument();
	});

	it('sends an alias to several people, and removes one', async () => {
		const sent = setup();
		await page.getByLabelText('Alias', { exact: true }).fill('team@example.com');
		await page.getByLabelText('Goes to').fill('ann@example.com, bob@example.com');
		await page.getByRole('button', { name: 'Save alias' }).click();
		await expect.element(page.getByLabelText('Alias', { exact: true })).toHaveValue('');
		await page.getByLabelText('Remove info@example.com').click();
		await vi.waitFor(() => expect(sent).toHaveLength(2));
		expect(sent).toEqual([
			{
				action: 'alias',
				from: 'team@example.com',
				to: ['ann@example.com', 'bob@example.com']
			},
			{ action: 'alias', from: 'info@example.com', to: [] }
		]);
	});
});
