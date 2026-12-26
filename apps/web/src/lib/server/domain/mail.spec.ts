import type { ChangeMail } from '@tramline/contracts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureLocalNode } from '../nodes/registry';
import * as templates from '../templates';
import { grantInstallAdmin, seedCtx } from '../testing';
import * as canvas from './canvas';
import * as changes from './changes';
import * as environments from './environments';
import * as mail from './mail';
import * as projects from './projects';
import * as services from './services';
import * as variables from './variables';

function setup() {
	const ctx = grantInstallAdmin(seedCtx());
	const dataDir = mkdtempSync(path.join(tmpdir(), 'tramline-mailbox-'));
	ctx.settings = { ...ctx.settings, baseDomain: 'apps.example.net', dataDir };
	const { node } = ensureLocalNode(ctx.db, dataDir);
	const project = projects.create(ctx, { name: 'Mail' });
	const env = environments.list(ctx, project.id)[0]!;
	const installed = templates.install(ctx, project.id, {
		template: 'mail',
		node: node.id,
		answers: { MAIL_HOSTNAME: 'mail.example.com', FIRST_MAILBOX: 'Ann@example.com' }
	});
	const id = installed.services.find((s) => s.key === 'mail')!.id;
	const get = () => mail.get(ctx, id, env.id);
	const change = (input: ChangeMail) => mail.change(ctx, id, env.id, input);
	const values = () => variables.effectiveVariables(ctx.db, ctx.secrets, env.id, id);
	const shown = (key: string) =>
		variables.list(ctx, { environmentId: env.id, serviceId: id }).find((v) => v.key === key);
	return { ctx, project, env, id, get, change, values, shown };
}

const addresses = (settings: { mailboxes: { address: string }[] }) =>
	settings.mailboxes.map((m) => m.address);

describe('mailboxes', () => {
	it('start with the one the template made, on the services that are mail servers', () => {
		const { ctx, project, env, id, get } = setup();
		expect(get()).toMatchObject({
			hostname: 'mail.example.com',
			webmail: null,
			mailboxes: [{ address: 'ann@example.com', postmaster: true, staged: 'added' }],
			aliases: [],
			unreadable: []
		});
		const shown = canvas.get(ctx, env.id).services;
		expect(shown.filter((s) => s.mailServer).map((s) => s.id)).toEqual([id]);

		const other = services.create(ctx, { projectId: project.id, kind: 'empty' });
		expect(() => mail.get(ctx, other.id, env.id)).toThrow("isn't a mail server");
		expect(() => mail.get(seedCtx(ctx.db), id, env.id)).toThrow('not found');
	});

	it('are added with a generated password, sealed, and shown only then', () => {
		const { ctx, env, get, change, values, shown } = setup();
		changes.deploy(ctx, env.id);
		const added = change({ action: 'add', address: ' Bob.Smith@Example.com ' });
		expect(added.password).toMatch(/^[A-Za-z2-9]{20}$/);
		expect(values().MAILBOX_BOB_SMITH).toBe(`bob.smith@example.com ${added.password}`);
		expect(shown('MAILBOX_BOB_SMITH')).toMatchObject({ value: null, sealed: true });
		expect(JSON.stringify(get())).not.toContain(added.password);
		expect(get().mailboxes).toMatchObject([
			{ address: 'ann@example.com', staged: null },
			{ address: 'bob.smith@example.com', postmaster: false, staged: 'added' }
		]);
		expect(get().webmail).toMatch(/^https?:\/\/webmail-/);

		// the same name at another domain gets a variable of its own
		const own = change({
			action: 'add',
			address: 'bob_smith@example.org',
			password: 'chosen-by-hand'
		});
		expect(own.password).toBeNull();
		expect(values().MAILBOX_BOB_SMITH_2).toBe('bob_smith@example.org chosen-by-hand');
		expect(() => change({ action: 'add', address: 'BOB.smith@example.com' })).toThrow(
			'already has a mailbox'
		);
	});

	it('get a new password where the old one was', () => {
		const { ctx, env, get, change, values, shown } = setup();
		change({ action: 'add', address: 'bob@example.com' });
		changes.deploy(ctx, env.id);
		// the template's first one keeps its password in a variable of its own
		const first = change({ action: 'password', address: 'ann@example.com' });
		expect(values().FIRST_PASSWORD).toBe(first.password);
		expect(values().MAILBOX_1).toBe('Ann@example.com ${{ FIRST_PASSWORD }}');
		expect(shown('FIRST_PASSWORD')!.sealed).toBe(true);
		change({ action: 'password', address: 'bob@example.com', password: 'another-one!' });
		expect(values().MAILBOX_BOB).toBe('bob@example.com another-one!');
		expect(get().mailboxes.map((m) => m.staged)).toEqual(['password', 'password']);
		expect(() => change({ action: 'password', address: 'eve@example.com' })).toThrow(
			'no mailbox here'
		);
	});

	it('are removed with what only went to them, but never the last one', () => {
		const { ctx, env, get, change, values } = setup();
		expect(() => change({ action: 'remove', address: 'ann@example.com' })).toThrow(
			'needs a mailbox'
		);
		change({ action: 'add', address: 'bob@example.com' });
		change({ action: 'alias', from: 'info@example.com', to: ['ann@example.com'] });
		change({
			action: 'alias',
			from: 'team@example.com',
			to: ['ann@example.com', 'bob@example.com']
		});
		changes.deploy(ctx, env.id);
		const left = change({ action: 'remove', address: 'ann@example.com' });
		expect(left.mailboxes).toEqual([
			{ address: 'bob@example.com', postmaster: true, staged: null },
			{ address: 'ann@example.com', postmaster: false, staged: 'removed' }
		]);
		expect(left.aliases).toEqual([{ from: 'team@example.com', to: ['bob@example.com'] }]);
		expect(left.aliasesStaged).toBe(true);
		expect(values()).not.toHaveProperty('FIRST_PASSWORD');

		// added again before a deploy, it's there as before with a new password
		change({ action: 'add', address: 'ann@example.com' });
		expect(addresses(get()).sort()).toEqual(['ann@example.com', 'bob@example.com']);
	});

	it('refuse passwords that would not arrive as typed', () => {
		const { change } = setup();
		for (const password of ['short', 'has a space in it', 'pässword-long', 'aaaaaa${{ X }}']) {
			expect(() => change({ action: 'add', address: 'bob@example.com', password })).toThrow();
		}
	});

	it('say which variables the server would skip', () => {
		const { ctx, env, id, get } = setup();
		variables.stage(ctx, {
			environmentId: env.id,
			serviceId: id,
			set: { MAILBOX_X: 'no-password@example.com', MAILBOX_Y: 'nobody secret-enough' },
			unset: []
		});
		expect(get().unreadable).toEqual(['MAILBOX_X', 'MAILBOX_Y']);
		expect(addresses(get())).toEqual(['ann@example.com']);
	});

	it('are in the order the start script reads them, for who is postmaster', () => {
		const { ctx, env, id, get } = setup();
		const keys = ['MAILBOX_10', 'MAILBOX_2', 'MAILBOX_ANN', 'MAILBOX_ANN_2', 'MAILBOX_ANNA'];
		variables.stage(ctx, {
			environmentId: env.id,
			serviceId: id,
			set: Object.fromEntries(keys.map((key, i) => [key, `m${i}@example.com long-enough`])),
			unset: ['MAILBOX_1']
		});
		const sorted = execFileSync('sort', ['-V'], {
			input: keys.join('\n'),
			encoding: 'utf8',
			env: { ...process.env, LC_ALL: 'C' }
		});
		expect(addresses(get())).toEqual(
			sorted
				.trim()
				.split('\n')
				.map((key) => `m${keys.indexOf(key)}@example.com`)
		);
	});
});

describe('aliases', () => {
	it('go to several people, are replaced as a whole, and go when nobody is left', () => {
		const { get, change, values } = setup();
		const from = 'Info@example.com';
		change({ action: 'alias', from, to: ['ann@example.com', 'pat@elsewhere.example'] });
		expect(values().MAIL_ALIASES).toBe(
			'info@example.com=ann@example.com,info@example.com=pat@elsewhere.example'
		);
		change({ action: 'alias', from, to: ['ann@example.com', 'ann@example.com'] });
		expect(get().aliases).toEqual([{ from: 'info@example.com', to: ['ann@example.com'] }]);
		expect(() => change({ action: 'add', address: from })).toThrow('is an alias');
		change({ action: 'alias', from, to: [] });
		expect(get().aliases).toEqual([]);
	});

	it('never stand in for a mailbox, or go round in a circle', () => {
		const { change } = setup();
		expect(() =>
			change({ action: 'alias', from: 'ann@example.com', to: ['bob@example.com'] })
		).toThrow('is a mailbox');
		expect(() =>
			change({ action: 'alias', from: 'info@example.com', to: ['info@example.com'] })
		).toThrow("can't go to itself");
	});
});
