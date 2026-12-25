import type { AgentHello } from '@tramline/contracts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { node } from '../db/schema';
import { buildDesiredState } from '../nodes/desired';
import { ensureLocalNode, recordHello, recordReport } from '../nodes/registry';
import { grantInstallAdmin, seedCtx, testSecrets } from '../testing';
import * as updates from './index';
import { compareVersions, latestRelease } from './releases';

const CONTAINER = 'f'.repeat(64);
const WEB = `ghcr.io/acme/tramline@sha256:${'a'.repeat(64)}`;
const AGENT = `ghcr.io/acme/tramline-agent@sha256:${'b'.repeat(64)}`;
const MANIFEST_URL =
	'https://github.com/acme/tramline/releases/download/v0.2.0/tramline-release.json';

const hello = (features: AgentHello['features'] = ['control-plane-update']): AgentHello => ({
	protocol: 1,
	agentVersion: '0.1.0',
	hostname: 'box',
	os: 'linux',
	arch: 'amd64',
	cpus: 4,
	memoryMb: 8192,
	docker: { version: '27.0.0' },
	features
});

/** GitHub, as far as the release check asks it. */
function github(
	options: { version?: string; manifest?: unknown; status?: number; assets?: boolean } = {}
) {
	const version = options.version ?? '0.2.0';
	const calls: string[] = [];
	const fake = (async (url: string | URL, init?: RequestInit) => {
		calls.push(`${url} ${(init?.headers as Record<string, string>)?.['user-agent']}`);
		if (String(url).startsWith('https://api.github.com/')) {
			if (options.status) return new Response('{}', { status: options.status });
			return Response.json({
				tag_name: `v${version}`,
				name: `Tramline ${version}`,
				html_url: `https://github.com/acme/tramline/releases/tag/v${version}`,
				published_at: '2026-12-08T09:00:00Z',
				body: '## What changed\n- Buckets',
				assets:
					options.assets === false
						? []
						: [{ name: 'tramline-release.json', browser_download_url: MANIFEST_URL }]
			});
		}
		return Response.json(
			options.manifest ?? {
				format: 1,
				version,
				commit: 'c'.repeat(40),
				images: { web: WEB, agent: AGENT }
			}
		);
	}) as typeof fetch;
	return { fetch: fake, calls };
}

/** An install on 0.1.0 in a container, its local agent online and able to update it. */
function setup(features?: AgentHello['features']) {
	const ctx = grantInstallAdmin(seedCtx());
	ctx.settings = {
		...ctx.settings,
		dataDir: mkdtempSync(path.join(tmpdir(), 'tramline-updates-')),
		version: '0.1.0',
		releases: 'acme/tramline'
	};
	const { node: local } = ensureLocalNode(ctx.db, ctx.settings.dataDir);
	recordHello(ctx.db, local.id, hello(features));
	updates.setControlPlaneContainer(CONTAINER);
	return { ctx, local };
}

afterEach(() => {
	updates.forgetReleases();
	updates.setControlPlaneContainer(undefined);
});

describe('compareVersions', () => {
	it('orders releases as semver does', () => {
		const sorted = ['0.10.0', '0.2.0', '0.2.0-rc.1', '0.2.0-rc.10', '0.2.0-rc.2', '1.0.0', '0.2.1'];
		expect(sorted.sort(compareVersions)).toEqual([
			'0.2.0-rc.1',
			'0.2.0-rc.2',
			'0.2.0-rc.10',
			'0.2.0',
			'0.2.1',
			'0.10.0',
			'1.0.0'
		]);
		expect(compareVersions('0.2.0', '0.2.0')).toBe(0);
	});
});

describe('the latest release', () => {
	it('is read from GitHub, with the images its manifest pins', async () => {
		const { fetch, calls } = github();
		const release = await latestRelease('acme/tramline', { version: '0.1.0', fetch });
		expect(release).toEqual({
			info: {
				version: '0.2.0',
				name: 'Tramline 0.2.0',
				url: 'https://github.com/acme/tramline/releases/tag/v0.2.0',
				publishedAt: '2026-12-08T09:00:00Z',
				notes: '## What changed\n- Buckets'
			},
			images: { web: WEB, agent: AGENT }
		});
		expect(calls).toEqual([
			'https://api.github.com/repos/acme/tramline/releases/latest tramline/0.1.0',
			`${MANIFEST_URL} tramline/0.1.0`
		]);
	});

	it("is refused when it can't be updated to safely", async () => {
		const check = (options: Parameters<typeof github>[0]) =>
			latestRelease('acme/tramline', { version: '0.1.0', fetch: github(options).fetch });
		await expect(check({ status: 404 })).rejects.toThrow('acme/tramline has no releases yet');
		await expect(check({ assets: false })).rejects.toThrow(/has no tramline-release\.json/);
		await expect(
			check({
				manifest: {
					format: 1,
					version: '0.1.9',
					commit: 'c'.repeat(40),
					images: { web: WEB, agent: AGENT }
				}
			})
		).rejects.toThrow(/isn't one Tramline can read/);
		// someone else's image, or one not pinned by digest
		for (const web of [
			`ghcr.io/mallory/tramline@sha256:${'a'.repeat(64)}`,
			'ghcr.io/acme/tramline:0.2.0',
			`docker.io/acme/tramline@sha256:${'a'.repeat(64)}`
		]) {
			await expect(
				check({
					manifest: {
						format: 1,
						version: '0.2.0',
						commit: 'c'.repeat(40),
						images: { web, agent: AGENT }
					}
				})
			).rejects.toThrow(/names an image Tramline won't run/);
		}
	});
});

describe('updating the control plane', () => {
	it('waits while a machine is restarting or changing size', () => {
		const { ctx, local } = setup();
		const action = (state: 'working' | 'waiting', ago = 0) =>
			ctx.db
				.update(node)
				.set({
					machineAction: {
						kind: 'resize',
						state,
						error: null,
						requestedBy: ctx.userId,
						requestedAt: new Date(Date.now() - ago).toISOString(),
						sentAt: null
					}
				})
				.where(eq(node.id, local.id))
				.run();
		action('working');
		expect(updates.status(ctx).blocked).toBe("local is changing size. Update once that's done.");
		// the provider is done, or Tramline lost track of it
		action('waiting');
		expect(updates.status(ctx).blocked).toBeNull();
		action('working', 60 * 60_000);
		expect(updates.status(ctx).blocked).toBeNull();
	});

	it('offers a newer release, and sends the update to the local agent', async () => {
		const { ctx, local } = setup();
		expect(updates.status(ctx)).toMatchObject({
			current: '0.1.0',
			release: true,
			latest: null,
			available: false,
			checking: true
		});

		await updates.check(ctx, { fetch: github().fetch });
		expect(updates.status(ctx)).toMatchObject({
			latest: { version: '0.2.0' },
			available: true,
			blocked: null,
			checkError: null,
			update: null
		});

		const asked = updates.install(ctx, { version: '0.2.0' });
		expect(asked.update).toMatchObject({
			version: '0.2.0',
			fromVersion: '0.1.0',
			state: 'requested'
		});
		expect(asked.blocked).toBe('An update is under way');
		expect(() => updates.install(ctx, { version: '0.2.0' })).toThrow('An update is under way');

		const desired = buildDesiredState(ctx.db, testSecrets, ctx.settings, local.id);
		expect(desired.controlPlaneUpdate).toEqual({
			id: asked.update!.id,
			version: '0.2.0',
			container: CONTAINER,
			web: WEB,
			agent: AGENT
		});

		// the agent says how it's going, then that it's done
		const report = (state: 'running' | 'succeeded', detail: string) =>
			recordReport(ctx.db, local.id, {
				containers: [],
				revision: null,
				controlPlaneUpdate: { id: asked.update!.id, state, detail }
			});
		report('running', 'Restarting the control plane on 0.2.0');
		expect(updates.status(ctx).update).toMatchObject({
			state: 'running',
			detail: 'Restarting the control plane on 0.2.0'
		});
		report('succeeded', 'Updated to 0.2.0');
		expect(updates.status(ctx).update).toMatchObject({
			state: 'succeeded',
			finishedAt: expect.any(String)
		});
		expect(
			buildDesiredState(ctx.db, testSecrets, ctx.settings, local.id).controlPlaneUpdate
		).toBeNull();
		// a late report changes nothing
		report('running', 'again');
		expect(updates.status(ctx).update).toMatchObject({ state: 'succeeded' });
	});

	it("says why it can't update, and only to the latest release", async () => {
		const { ctx } = setup(['self-update']);
		await updates.check(ctx, { fetch: github().fetch });
		expect(updates.status(ctx).blocked).toMatch(/agent next to Tramline can't do updates/);
		expect(() => updates.install(ctx, { version: '0.2.0' })).toThrow(/can't do updates/);

		const other = setup();
		await updates.check(other.ctx, { fetch: github().fetch });
		expect(() => updates.install(other.ctx, { version: '0.3.0' })).toThrow(
			"0.3.0 isn't the latest release; 0.2.0 is"
		);

		updates.setControlPlaneContainer(null);
		expect(updates.status(other.ctx).blocked).toMatch(/isn't running in a container/);

		// a build of main isn't offered releases, which could be older than it
		other.ctx.settings = { ...other.ctx.settings, version: '3f2a9c1b7e04aa' };
		expect(updates.status(other.ctx)).toMatchObject({
			release: false,
			available: false,
			blocked: expect.stringMatching(/build of main \(3f2a9c1b7e04\)/)
		});

		// already there
		other.ctx.settings = { ...other.ctx.settings, version: '0.2.0' };
		updates.setControlPlaneContainer(CONTAINER);
		expect(updates.status(other.ctx).available).toBe(false);
		expect(() => updates.install(other.ctx, { version: '0.2.0' })).toThrow('already on 0.2.0');
	});

	it('keeps the last release it knew when a check fails, and says why', async () => {
		const { ctx } = setup();
		await updates.check(ctx, { fetch: github().fetch });
		await updates.check(ctx, { fetch: github({ status: 502 }).fetch });
		expect(updates.status(ctx)).toMatchObject({
			latest: { version: '0.2.0' },
			checkError: "GitHub answered 502 for acme/tramline's latest release"
		});
	});

	it('is only for install admins, and checks are off with TRAMLINE_UPDATES=off', async () => {
		const { ctx } = setup();
		const member = seedCtx(ctx.db);
		expect(() => updates.status(member)).toThrow(/install's admins/);
		expect(() => updates.install(member, { version: '0.2.0' })).toThrow(/install's admins/);

		ctx.settings = { ...ctx.settings, releases: null };
		await expect(updates.check(ctx)).rejects.toThrow(/off/);
		expect(updates.status(ctx).checking).toBe(false);
	});
});
