import { AGENT_FEATURES, parseReferences, Template } from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { customDomain, deployment } from '../db/schema';
import * as changes from '../domain/changes';
import * as environments from '../domain/environments';
import * as nodes from '../domain/nodes';
import { open } from '../domain/open';
import * as projects from '../domain/projects';
import * as services from '../domain/services';
import * as variables from '../domain/variables';
import { buildDesiredState } from '../nodes/desired';
import { reconcile } from '../nodes/reconciler';
import { ensureLocalNode, join, recordHello } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as templates from './index';
import { mail, MAIL_DNS, MAIL_SEND, MAIL_START } from './mail';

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
			for (const value of Object.values({ ...s.variables, ...s.forwarded?.variables })) {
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
		for (const script of [MAIL_START, MAIL_DNS, MAIL_SEND])
			execFileSync('bash', ['-n'], { input: script });
		// what the server's own programs could read
		expect(MAIL_START).toContain('unset FIRST_PASSWORD');
	});

	it('says which ports it opens, and is only for an install admin who chose a machine', () => {
		const { ctx, project, install } = setup();
		const { services: listed, requests } = templates.get(ctx, 'mail');
		expect(listed.map((s) => [s.key, s.publicPorts, s.front])).toEqual([
			['mail', [25, 465, 587, 993], false],
			['send', [], true],
			['webmail', [], false]
		]);
		// what the machine it runs on needs, which isn't where it sends from
		expect(requests.memoryMb).toBe(768 + 128);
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

	it('refuses a part for forwarded ports when nothing opens any', () => {
		const [server, send, webmail] = mail.services;
		const closed = {
			...server!,
			config: { ...server!.config, networking: {} }
		};
		const messages = (services: typeof mail.services) =>
			Template.safeParse({ ...mail, services }).error?.issues.map((i) => i.message) ?? [];
		expect(messages([closed, send!, webmail!])).toEqual([
			'mail says what changes when its ports are forwarded, but opens none',
			expect.stringContaining('send is for the machine another service')
		]);
		expect(messages(mail.services)).toEqual([]);
	});

	it('refuses a domain that isn’t the answer to a required question', () => {
		const questions = mail.questions!.map((q) => ({ ...q, required: false }));
		expect(Template.safeParse({ ...mail, questions }).success).toBe(false);
	});
});

describe('the mail server template at home, behind a public machine', () => {
	const key = (n: number) => `${String(n).padStart(43, 'A')}=`;
	const hello = (n: number, endpoint: string | null) => ({
		protocol: 1 as const,
		agentVersion: 'test',
		hostname: `box-${n}`,
		os: 'linux',
		arch: 'amd64' as const,
		cpus: 4,
		memoryMb: 8192,
		docker: { version: '27.0.0' },
		features: [...AGENT_FEATURES],
		mesh: { publicKey: key(n), endpoint }
	});

	function behind() {
		const t = setup();
		grantInstallAdmin(t.ctx);
		const vps = t.node.id;
		recordHello(t.ctx.db, vps, hello(1, '203.0.113.9:51820'));
		const { token } = nodes.createJoinToken(t.ctx, { name: 'home' }, 'http://x');
		const home = join(t.ctx.db, token, hello(2, null)).nodeId;
		return { ...t, vps, home };
	}

	it('opens its ports there, and adds what sends its mail from there', () => {
		const { ctx, env, install, vps, home } = behind();
		const result = install({ node: home, portsNode: vps });
		expect(result.services.map((s) => s.name)).toEqual(['mail', 'mail-out', 'webmail']);
		const id = (k: string) => result.services.find((s) => s.key === k)!.id;
		const config = (k: string) => services.getConfig(ctx, id(k), env.id).effective;
		expect(['mail', 'send', 'webmail'].map((k) => config(k).deploy.node)).toEqual([
			home,
			vps,
			home
		]);
		expect(config('mail').networking).toMatchObject({
			publicPortsNode: vps,
			port: 2526,
			privatePort: true,
			certificate: 'mail.example.com'
		});
		expect(config('mail').networking.publicPorts!.map((p) => [p.port, p.target])).toEqual([
			[25, 12525],
			[465, 10465],
			[587, 10587],
			[993, 10993]
		]);
		expect(config('mail').networking.publicPorts!.every((p) => p.proxyProtocol)).toBe(true);
		expect(config('send').networking.publicPortsNode ?? null).toBeNull();
		// only the mail server can sign in to it, and nobody reads that password
		const sending = variables.list(ctx, { environmentId: env.id, serviceId: id('send') });
		expect(sending.find((v) => v.key === 'SEND_PASSWORD')).toMatchObject({ sealed: true });
	});

	it('has no website on its private ports, though it has a domain', async () => {
		const { ctx, env, install, vps, home } = behind();
		const result = install({ node: home, portsNode: vps });
		const id = (k: string) => result.services.find((s) => s.key === k)!.id;
		ctx.db.update(customDomain).set({ status: 'verified' }).run();
		const made = changes.deploy(ctx, env.id);
		expect(made).toHaveLength(3);
		reconcile(ctx.db, ctx.settings);
		for (const d of made) {
			ctx.db.update(deployment).set({ status: 'active' }).where(eq(deployment.id, d.id)).run();
		}
		const on = (nodeId: string) => buildDesiredState(ctx.db, testSecrets, ctx.settings, nodeId);
		const front = on(vps);
		const back = on(home);
		// only the webmail is on the web; for the mail name, just its certificate's checks are let through
		for (const state of [front, back]) {
			expect(state.ingress.routes.map((r) => r.host)).not.toContain('mail.example.com');
		}
		expect(front.ingress.routes).toHaveLength(1);
		expect(front.ingress.challenges!.map((c) => c.host)).toEqual(['mail.example.com']);
		expect(front.portForwards![0]!.ports.map((p) => p.port)).toEqual([25, 465, 587, 993]);
		await expect(open(ctx, id('mail'), env.id)).rejects.toThrow('has no port to open');

		// the two reach each other by name, and share the password
		const sender = front.containers.find((c) => c.serviceId === id('send'))!;
		const server = back.containers.find((c) => c.serviceId === id('mail'))!;
		expect(server.env).toMatchObject({
			MAIL_FORWARDED: '1',
			RELAY_HOST: 'mail-out.production.tramline.internal:2525',
			RELAY_USER: sender.env.SEND_USER,
			RELAY_PASSWORD: sender.env.SEND_PASSWORD,
			SEND_THROUGH: ''
		});
		expect(sender.env.MAIL_SERVER).toBe('mail.production.tramline.internal');
		expect(front.mesh!.links.map((l) => l.alias)).toContain(sender.env.MAIL_SERVER);
		expect(back.mesh!.links.map((l) => l.alias)).toContain('mail-out.production.tramline.internal');
	});

	it('sends through the relay it was given, from there', () => {
		const { ctx, env, install, vps, home } = behind();
		const relay = { RELAY_HOST: 'smtp.relay.example:587', RELAY_USER: 'us', RELAY_PASSWORD: 'x' };
		const result = install({
			node: home,
			portsNode: vps,
			answers: { ...answers, ...relay }
		});
		const values = (k: string) =>
			Object.fromEntries(
				variables
					.list(ctx, {
						environmentId: env.id,
						serviceId: result.services.find((s) => s.key === k)!.id
					})
					.map((v) => [v.key, v.sealed ? 'sealed' : v.value])
			);
		expect(values('send')).toMatchObject({ ...relay, RELAY_PASSWORD: 'sealed' });
		expect(values('mail')).toMatchObject({ SEND_THROUGH: '${{ mail-out.RELAY_HOST }}' });
	});

	it('is as before when both are the same machine, and wants one that exists', () => {
		const { ctx, env, install, vps, home } = behind();
		expect(() => install({ node: null, portsNode: vps })).toThrow(
			'Choose the machine Mail server runs on'
		);
		expect(() => install({ node: home, portsNode: 'node_gone' })).toThrow('Node not found');
		expect(() =>
			install({ template: 'uptime-kuma', answers: {}, node: home, portsNode: vps })
		).toThrow("doesn't open ports to the internet");
		const result = install({ node: vps, portsNode: vps });
		expect(result.services.map((s) => s.name)).toEqual(['mail', 'webmail']);
		const { networking } = services.getConfig(ctx, result.services[0]!.id, env.id).effective;
		expect(networking).toMatchObject({ publicPortsNode: null, port: null });
		expect(networking.publicPorts!.map((p) => p.target)).toEqual([25, 465, 587, 993]);
	});
});
