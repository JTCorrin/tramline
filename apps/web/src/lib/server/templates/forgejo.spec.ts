import { Template } from '@tramline/contracts';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import * as environments from '../domain/environments';
import * as projects from '../domain/projects';
import * as variables from '../domain/variables';
import { seedCtx } from '../testing';
import { forgejo, FORGEJO_START, RUNNER_START } from './forgejo';
import * as templates from './index';

describe('the Forgejo template', () => {
	it('shares one runner secret, reveals only the admin password, and closes registration', () => {
		const ctx = seedCtx();
		const project = projects.create(ctx, { name: 'Code' });
		const [env] = environments.list(ctx, project.id);
		const result = templates.installTemplate(ctx, project.id, Template.parse(forgejo), {
			template: 'forgejo',
			answers: { ADMIN_USERNAME: 'boss', ADMIN_EMAIL: 'boss@example.com' }
		});
		expect(result.secrets?.map((s) => s.label)).toEqual(['Forgejo admin password']);

		const [server, runner] = result.services.map((s) =>
			Object.fromEntries(
				variables.list(ctx, { environmentId: env!.id, serviceId: s.id }).map((v) => [v.key, v])
			)
		);
		expect(server!.ADMIN_USERNAME!.value).toBe('boss');
		expect(server!.ADMIN_PASSWORD!.sealed).toBe(true);
		expect(server!.RUNNER_SECRET!.sealed).toBe(true);
		expect(server!.FORGEJO__service__DISABLE_REGISTRATION!.value).toBe('true');
		expect(runner!.REGISTRATION_SECRET!.value).toBe('${{ forgejo.RUNNER_SECRET }}');
	});

	it('has shell scripts that parse, and keeps secrets out of what runs next', () => {
		for (const script of [FORGEJO_START, RUNNER_START]) {
			execFileSync('sh', ['-n'], { input: script });
		}
		expect(FORGEJO_START).toMatch(/unset ADMIN_PASSWORD RUNNER_SECRET\nexec /);
		// host-mode jobs get the runner's environment
		expect(RUNNER_START).toMatch(/unset REGISTRATION_SECRET\n[\s\S]*exec /);
	});

	it("works out the runner's id as Forgejo does", () => {
		const line = RUNNER_START.match(/uuid=\$\([\s\S]*?\/'\)/)![0];
		const uuid = execFileSync('sh', ['-c', `${line}; printf %s "$uuid"`], {
			// the example in Forgejo's documentation
			env: { ...process.env, REGISTRATION_SECRET: '7c31591e8b67225a'.padEnd(40, '0') }
		}).toString();
		expect(uuid).toBe('37633331-3539-3165-3862-363732323561');
	});
});
