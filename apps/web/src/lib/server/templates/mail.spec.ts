import { parseReferences, Template } from '@tramline/contracts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { customDomain } from '../db/schema';
import * as environments from '../domain/environments';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import * as variables from '../domain/variables';
import { ensureLocalNode } from '../nodes/registry';
import { grantInstallAdmin, seedCtx } from '../testing';
import * as templates from './index';
import { mail, MAIL_DNS, MAIL_START } from './mail';

const template = Template.parse(mail);
const answers = { MAIL_HOSTNAME: 'Mail.Example.com.', FIRST_MAILBOX: 'ann@example.com' };

function setup() {
	const ctx = seedCtx();
	ctx.settings = {
		...ctx.settings,
		baseDomain: 'apps.example.net',
		dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-mail-'))
	};
	const { node } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	const project = projects.create(ctx, { name: 'Mail' });
	const [env] = environments.list(ctx, project.id);
	const install = (input: object = {}) =>
		templates.install(ctx, project.id, { template: 'mail', answers, node: node.id, ...input });
	return { ctx, node, project, env: env!, install };
}

describe('the mail server template', () => {
	it('only refers to variables that exist, and has scripts that parse', () => {
		const byKey = new Map(template.services.map((s) => [s.key, s]));
		for (const s of template.services) {
			for (const value of Object.values(s.variables)) {
				if (typeof value !== 'string') continue;
				for (const ref of parseReferences(value)) {
					if (ref.namespace === 'answers') {
						expect(template.questions.map((q) => q.key)).toContain(ref.key);
					} else if (!ref.key.startsWith('TRAMLINE_')) {
						const owner = ref.namespace ? byKey.get(ref.namespace)! : s;
						expect(Object.keys(owner.variables)).toContain(ref.key);
					}
				}
			}
		}
		for (const script of [MAIL_START, MAIL_DNS]) execFileSync('bash', ['-n'], { input: script });
		// what the server's own programs could read
		expect(MAIL_START).toContain('unset FIRST_PASSWORD');
	});

	it('says which ports it opens, and is only for an install admin who chose a machine', () => {
		const { ctx, project, install } = setup();
		expect(templates.get(ctx, 'mail').services.map((s) => s.publicPorts)).toEqual([
			[25, 465, 587, 993],
			[]
		]);
		expect(() => install()).toThrow("Only this install's admins can open ports to the internet");
		grantInstallAdmin(ctx);
		expect(() => install({ node: null })).toThrow('choose the machine they open on');
		expect(() => install({ answers: { ...answers, MAIL_HOSTNAME: 'not a name' } })).toThrow(
			'Mail server’s name: Enter a domain like app.example.com'
		);
		expect(services.list(ctx, project.id)).toEqual([]);
	});

	it('gives its ports, domain and certificate to one environment, as two can’t have them', () => {
		const { ctx, node, project, env, install } = setup();
		grantInstallAdmin(ctx);
		const staging = environments.create(ctx, { projectId: project.id, name: 'staging' });
		const result = install({ environment: staging.id });
		const id = result.services.find((s) => s.key === 'mail')!.id;
		const networking = (environmentId: string) =>
			services.getConfig(ctx, id, environmentId).effective;

		expect(networking(staging.id)).toMatchObject({
			deploy: { node: node.id },
			networking: { certificate: 'mail.example.com', port: null }
		});
		expect(networking(staging.id).networking.publicPorts).toHaveLength(4);
		// the server calls itself what its certificate does, however the name was typed
		const named = variables.list(ctx, { environmentId: staging.id, serviceId: id });
		expect(named.find((v) => v.key === 'OVERRIDE_HOSTNAME')!.value).toBe('mail.example.com');
		expect(networking(env.id).networking).toMatchObject({ publicPorts: [], certificate: null });
		expect(ctx.db.select().from(customDomain).all()).toMatchObject([
			{ hostname: 'mail.example.com', environmentId: staging.id, status: 'pending' }
		]);
		expect(result.secrets.map((s) => s.key)).toContain('FIRST_PASSWORD');

		// the name is taken now, and nothing is left behind by trying again
		expect(() => install()).toThrow('mail.example.com is already in use');
		expect(services.list(ctx, project.id)).toHaveLength(2);
	});

	it('can’t be saved as one of an organization’s own', () => {
		const { ctx } = setup();
		expect(() => templates.saveOwn(ctx, { ...mail, id: 'ours' })).toThrow(
			"a saved template can't open public ports"
		);
	});

	it('refuses a domain that isn’t the answer to a required question', () => {
		const questions = mail.questions!.map((q) => ({ ...q, required: false }));
		expect(Template.safeParse({ ...mail, questions }).success).toBe(false);
	});
});
