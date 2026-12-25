import { createHash } from 'node:crypto';
import type { DesiredBuild } from '@tramline/contracts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { pack } from 'tar-stream';
import { describe, expect, it, vi } from 'vitest';
import {
	Builder,
	cacheBudgetMb,
	cacheVolume,
	CLONE_SCRIPT,
	jobContainerName,
	gitAuth,
	safeSubdirectory,
	secretsHash
} from './builder';
import {
	buildMemoryLimit,
	RAILPACK_PREPARE_SCRIPT,
	ranOutOfMemory,
	secretEnvironment
} from './builder/helpers';
import { BUILDKIT_IMAGE, RAILPACK, TRIVY } from './pins';
import {
	extractFile,
	railpackBinary,
	releaseBinary,
	TRIVY_TOOL,
	type ReleaseTool
} from './railpack';
import { FakeRuntime, fakeTools, imageArchive, IMAGE_ARCHIVE, stateDirWithTools } from './testing';

const COMMIT = 'a'.repeat(40);

/** `buildctl`, or a versioned tool on the cache volume like `…/railpack-v0.43.0`. */
const isTool = (path: string, name: string) =>
	path === name || (path.split('/').at(-1) ?? '').startsWith(`${name}-`);

function job(overrides: Partial<DesiredBuild> = {}): DesiredBuild {
	return {
		deploymentId: 'dep_1',
		serviceId: 'svc_1',
		organizationId: 'org_1',
		repo: 'https://github.com/acme/api',
		ref: 'main',
		commit: null,
		token: null,
		rootDirectory: '/',
		builder: 'railpack',
		dockerfilePath: null,
		buildCommand: null,
		startCommand: null,
		image: 'tramline/svc_1:dep_1',
		secrets: { NPM_TOKEN: 'npm_secret_value', PORT: '8080' },
		scan: 'off',
		...overrides
	};
}

/** A builder whose fake runtime behaves like a successful build unless told otherwise. */
function setup(
	options: {
		dockerfile?: boolean;
		fail?: string;
		prepareExit?: number[];
		disk?: { usedMb: number; totalMb: number } | null;
		freeMb?: number;
		pushRetryMs?: number[];
		/** What the build writes instead of an archive of its image. */
		archive?: Buffer;
		contained?: (container: string) => Promise<string | null>;
	} = {}
) {
	const runtime = new FakeRuntime();
	// cached tool binaries, so tests don't download
	const stateDir = stateDirWithTools();
	const prepareExits = [...(options.prepareExit ?? [0])];
	runtime.onExec = (cmd, { onLine, stdout }) => {
		const program = cmd[0]!;
		if (program === 'sh' && cmd[3] === 'railpack-prepare') {
			onLine('stdout', '↳ Detected Node');
			return prepareExits.shift() ?? 0;
		}
		if (program === 'sh') {
			if (options.fail === 'clone') return 128;
			onLine('stdout', COMMIT);
			return 0;
		}
		// tools aren't on the cache volume yet
		if (program === 'test' && cmd[1] === '-x') return 1;
		if (program === 'test') return options.dockerfile ? 0 : 1;
		if (isTool(program, 'railpack')) {
			onLine('stdout', '↳ Detected Node');
			return prepareExits.shift() ?? 0;
		}
		if (program === 'buildctl' && cmd[1] === 'build') {
			if (options.fail === 'build') return 1;
			if (options.fail === 'oom') {
				onLine(
					'stderr',
					'ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 137'
				);
				return 1;
			}
			runtime.images.set('tramline/svc_1:dep_1', { id: 'sha256:built000000000000', created: 100 });
			stdout?.write(options.archive ?? IMAGE_ARCHIVE);
			return 0;
		}
		return 0;
	};
	const lines: string[] = [];
	const builder = new Builder(runtime, {
		stateDir,
		tools: fakeTools,
		nodeId: () => 'node_1',
		onLine: (_, line) => lines.push(line),
		readyPollMs: 1,
		pushRetryMs: options.pushRetryMs ?? [1],
		contained: options.contained,
		...(options.disk !== undefined ? { disk: () => options.disk! } : {}),
		...(options.freeMb !== undefined ? { freeMemoryMb: () => options.freeMb! } : {})
	});
	return { runtime, builder, lines, stateDir };
}

const execOf = (runtime: FakeRuntime, program: string, sub?: string) =>
	runtime.execs.find((e) => {
		if (program === 'railpack') return e.cmd[0] === 'sh' && e.cmd[3] === 'railpack-prepare';
		if (program === 'sh') return e.cmd[0] === 'sh' && e.cmd[3] !== 'railpack-prepare';
		return isTool(e.cmd[0]!, program) && (!sub || e.cmd[1] === sub);
	});

describe('Builder', () => {
	it('clones, plans with Railpack and builds with secrets kept out of the command line', async () => {
		const { runtime, builder, lines } = setup();
		const result = await builder.build(job());
		expect(result).toEqual({
			deploymentId: 'dep_1',
			state: 'succeeded',
			image: 'sha256:built000000000000',
			commit: COMMIT,
			error: null,
			scan: null
		});

		const clone = execOf(runtime, 'sh')!;
		expect(clone.cmd).toEqual(['sh', '-c', CLONE_SCRIPT]);
		expect(clone.env).toMatchObject({
			REPO: 'https://github.com/acme/api',
			REF: 'main',
			GIT_TERMINAL_PROMPT: '0'
		});
		expect(clone.env).not.toHaveProperty('GIT_CONFIG_COUNT');

		const prepare = execOf(runtime, 'railpack')!;
		expect(prepare.cmd).toEqual(
			expect.arrayContaining(['railpack-prepare', 'prepare', '/home/user/work/src'])
		);
		// secret values never appear in the docker exec command line
		expect(prepare.cmd.join(' ')).not.toContain('npm_secret_value');
		expect(prepare.cmd).toContain('NPM_TOKEN=TRAMLINE_SECRET_0 PORT=TRAMLINE_SECRET_1');
		const env = { TRAMLINE_SECRET_0: 'npm_secret_value', TRAMLINE_SECRET_1: '8080' };
		expect(prepare.env).toEqual(env);

		const build = execOf(runtime, 'buildctl', 'build')!;
		expect(build.cmd).toEqual(
			expect.arrayContaining([
				'--frontend=gateway.v0',
				`source=${RAILPACK.frontend}`,
				'build-arg:cache-key=svc_1',
				`build-arg:secrets-hash=${secretsHash(job().secrets)}`,
				'--secret',
				'id=NPM_TOKEN,env=TRAMLINE_SECRET_0',
				'type=docker,name=tramline/svc_1:dep_1'
			])
		);
		// values only travel in the build process's environment
		expect(build.cmd.join(' ')).not.toContain('npm_secret_value');
		expect(build.env).toEqual(env);

		expect(lines).toEqual(
			expect.arrayContaining([
				`Checked out ${COMMIT.slice(0, 7)}`,
				`Building with Railpack ${RAILPACK.version}`,
				'↳ Detected Node'
			])
		);
		expect(lines.join('\n')).not.toContain('npm_secret_value');
		// the job's builder is thrown away, with everything in it
		expect(runtime.containers.has(jobContainerName('dep_1'))).toBe(false);
		expect(runtime.calls.at(-1)).toBe(`remove ${jobContainerName('dep_1')}`);
	});

	it('runs nothing of the repository until its builder is contained', async () => {
		let release = (_: string | null) => {};
		const { runtime, builder, lines } = setup({
			contained: () => new Promise((resolve) => (release = resolve))
		});
		const building = builder.build(job());
		await vi.waitFor(() => expect(execOf(runtime, 'buildctl', 'debug')).toBeDefined());
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(execOf(runtime, 'sh')).toBeUndefined();
		release('no DOCKER-USER');
		expect((await building).state).toBe('succeeded');
		expect(lines).toContain("This build isn't contained: no DOCKER-USER");
	});

	it('uses a Dockerfile when the repository has one, or when asked to', async () => {
		const { runtime, builder } = setup({ dockerfile: true });
		await builder.build(job({ rootDirectory: 'services/api' }));
		expect(execOf(runtime, 'railpack')).toBeUndefined();
		expect(execOf(runtime, 'buildctl', 'build')!.cmd).toEqual(
			expect.arrayContaining([
				'--frontend=dockerfile.v0',
				'context=/home/user/work/src/services/api',
				'dockerfile=/home/user/work/src/services/api',
				'filename=Dockerfile'
			])
		);

		const explicit = setup();
		await explicit.builder.build(
			job({ builder: 'dockerfile', dockerfilePath: 'docker/prod.Dockerfile' })
		);
		expect(execOf(explicit.runtime, 'buildctl', 'build')!.cmd).toEqual(
			expect.arrayContaining(['dockerfile=/home/user/work/src/docker', 'filename=prod.Dockerfile'])
		);

		// path traversal in dockerfilePath stays confined inside context
		const traversal = setup();
		await traversal.builder.build(
			job({ builder: 'dockerfile', dockerfilePath: '../../../etc/passwd' })
		);
		expect(execOf(traversal.runtime, 'buildctl', 'build')!.cmd).toEqual(
			expect.arrayContaining(['dockerfile=/home/user/work/src/etc', 'filename=passwd'])
		);
	});

	it('authenticates private clones through git config in the environment', async () => {
		const { runtime, builder } = setup();
		await builder.build(job({ token: 'ghs_installation', commit: 'b'.repeat(40) }));
		const clone = execOf(runtime, 'sh')!;
		expect(clone.env).toMatchObject({
			REF: 'b'.repeat(40),
			GIT_CONFIG_COUNT: '1',
			GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
			GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_installation').toString('base64')}`
		});
		expect(clone.env!.REPO).toBe('https://github.com/acme/api');
	});

	it('reports failures at each step', async () => {
		expect(await setup({ fail: 'clone' }).builder.build(job())).toMatchObject({
			state: 'failed',
			error: 'Could not fetch main from https://github.com/acme/api'
		});
		expect(await setup({ prepareExit: [1] }).builder.build(job())).toMatchObject({
			state: 'failed',
			commit: COMMIT,
			error: 'Railpack could not plan this app'
		});
		expect(await setup({ fail: 'build' }).builder.build(job())).toMatchObject({
			state: 'failed',
			error: 'The build failed; see the build log'
		});
	});

	it('says when a build ran out of memory, from its output or from Docker', async () => {
		expect(await setup({ fail: 'oom' }).builder.build(job({ memoryMb: 1500 }))).toMatchObject({
			state: 'failed',
			commit: COMMIT,
			error: expect.stringMatching(/^The build ran out of memory: it had 1500 MB on this node/)
		});
		// killed with no telling output: Docker saw the kernel kill something in the builder
		const { runtime, builder } = setup({ fail: 'build' });
		runtime.oom.add(jobContainerName('dep_1'));
		expect((await builder.build(job())).error).toMatch(/ran out of memory: it had 4096 MB/);
	});

	it('builds within its plan, the ceiling and the memory free now', async () => {
		const limitOf = async (options: Parameters<typeof setup>[0], build: Partial<DesiredBuild>) => {
			const { runtime, builder, lines } = setup(options);
			let memoryMb: number | null = null;
			const run = runtime.run.bind(runtime);
			runtime.run = async (spec) => {
				memoryMb = spec.security.memoryMb;
				await run(spec);
			};
			await builder.build(job(build));
			expect(lines).toContain(`Building with up to ${memoryMb} MB of memory`);
			return memoryMb;
		};
		expect(await limitOf({}, {})).toBe(4096);
		expect(await limitOf({}, { memoryMb: 1800 })).toBe(1800);
		expect(await limitOf({}, { memoryMb: 9000 })).toBe(4096);
		// services with no limit use memory nothing reserved: what's free now counts too
		expect(await limitOf({ freeMb: 1500 }, { memoryMb: 3000 })).toBe(1500 - 256);
		// never below the minimum, so a crowded node still gets a chance
		expect(await limitOf({ freeMb: 300 }, {})).toBe(512);
	});

	it('retries a transient Railpack failure once', async () => {
		const { runtime, builder } = setup({ prepareExit: [75, 0] });
		expect((await builder.build(job())).state).toBe('succeeded');
		expect(
			runtime.execs.filter((e) => e.cmd[0] === 'sh' && e.cmd[3] === 'railpack-prepare')
		).toHaveLength(2);
	});

	it('trims the build cache to its budget after each build, while the builder is up', async () => {
		const pruneOf = (runtime: FakeRuntime) =>
			runtime.execs
				.filter((e) => e.cmd[0] === 'buildctl' && e.cmd[1] === 'prune')
				.map((e) => e.cmd);
		// a tenth of a 50 GB disk
		const roomy = setup({ disk: { usedMb: 10_000, totalMb: 51_200 } });
		await roomy.builder.build(job());
		expect(pruneOf(roomy.runtime)).toEqual([['buildctl', 'prune', '--keep-storage', '5120']]);
		// the build's last command, just before the builder goes
		expect(roomy.runtime.execs.at(-1)!.cmd.slice(0, 2)).toEqual(['buildctl', 'prune']);
		expect(roomy.runtime.calls.at(-1)).toBe(`remove ${jobContainerName('dep_1')}`);
		// a failed build left cache too
		const failed = setup({ fail: 'build', disk: { usedMb: 18_000, totalMb: 20_000 } });
		await failed.builder.build(job());
		expect(pruneOf(failed.runtime)).toEqual([['buildctl', 'prune', '--keep-storage', '512']]);
		// a prune that fails is only logged: the build stands
		const broken = setup({ disk: null });
		const base = broken.runtime.onExec!;
		broken.runtime.onExec = (cmd, o) => (cmd[1] === 'prune' ? 1 : base(cmd, o));
		expect((await broken.builder.build(job())).state).toBe('succeeded');
		expect(pruneOf(broken.runtime)).toEqual([['buildctl', 'prune', '--keep-storage', '2048']]);
	});

	it('sizes the build cache by the disk', () => {
		expect(cacheBudgetMb(null)).toBe(2_048);
		expect(cacheBudgetMb({ usedMb: 0, totalMb: 0 })).toBe(2_048);
		// a tenth, at least 1 GB and at most 10 GB
		expect(cacheBudgetMb({ usedMb: 1_000, totalMb: 8_000 })).toBe(1_024);
		expect(cacheBudgetMb({ usedMb: 1_000, totalMb: 20_480 })).toBe(2_048);
		expect(cacheBudgetMb({ usedMb: 1_000, totalMb: 500_000 })).toBe(10_240);
		// a disk 85% full or more keeps the least
		expect(cacheBudgetMb({ usedMb: 17_408, totalMb: 20_480 })).toBe(512);
	});

	it('keeps only the newest built images of a service', async () => {
		const { runtime, builder } = setup();
		for (let i = 0; i < 4; i++)
			runtime.images.set(`tramline/svc_1:old${i}`, { id: `sha256:old${i}`, created: i });
		await builder.build(job());
		expect(runtime.calls.filter((c) => c.startsWith('rmi'))).toEqual([
			'rmi sha256:old1',
			'rmi sha256:old0'
		]);
	});

	it('runs each build in a sandboxed builder of its own, on its organization’s cache', async () => {
		const { runtime, builder } = setup();
		const started: unknown[] = [];
		const run = runtime.run.bind(runtime);
		runtime.run = async (spec) => {
			started.push(spec);
			await run(spec);
		};
		await builder.build(job());
		await builder.build(job({ deploymentId: 'dep_2', organizationId: 'org_2' }));
		expect(started).toEqual([
			expect.objectContaining({
				name: jobContainerName('dep_1'),
				image: BUILDKIT_IMAGE,
				// no --oci-worker-no-process-sandbox: build steps run in sandboxes of their own
				volumes: [
					{ name: cacheVolume('node_1', 'org_1'), target: '/home/user/.local/share/buildkit' }
				],
				security: expect.objectContaining({
					noNewPrivileges: false,
					unconfined: true,
					unmaskSystemPaths: true,
					memoryMb: 4096,
					pidsLimit: 4096
				}),
				labels: expect.objectContaining({ 'tramline.role': 'build-job', 'tramline.node': 'node_1' })
			}),
			expect.objectContaining({
				name: jobContainerName('dep_2'),
				volumes: [
					{ name: cacheVolume('node_1', 'org_2'), target: '/home/user/.local/share/buildkit' }
				]
			})
		]);
		expect((started[0] as { cmd?: string[] }).cmd).toBeUndefined();
		expect((started[0] as { binds?: string[] }).binds).toBeUndefined();
		// Railpack goes on the cache volume, under its version
		expect(
			runtime.files
				.get(
					`${jobContainerName('dep_1')}:/home/user/.local/share/buildkit/tools/railpack-${RAILPACK.version}`
				)
				?.toString()
		).toBe('binary');
	});

	it('stops a build when it is cancelled: its builder goes, and so does everything in it', async () => {
		const { runtime, builder } = setup();
		const controller = new AbortController();
		const base = runtime.onExec;
		runtime.onExec = (cmd, options) => {
			if (cmd[0] === 'buildctl' && cmd[1] === 'build') {
				controller.abort(new Error('Timed out after 30 minutes'));
				return 137;
			}
			return base(cmd, options);
		};
		expect(await builder.build(job(), controller.signal)).toMatchObject({
			state: 'failed',
			error: 'Timed out after 30 minutes'
		});
		expect(runtime.containers.has(jobContainerName('dep_1'))).toBe(false);

		// cancelled before it starts: nothing runs
		runtime.calls = [];
		const early = new AbortController();
		early.abort(new Error('No longer wanted'));
		expect(await builder.build(job(), early.signal)).toMatchObject({
			state: 'failed',
			error: 'No longer wanted'
		});
		expect(runtime.calls.some((c) => c.startsWith('run '))).toBe(false);
	});

	it('clears out builders a previous run left behind', async () => {
		const { runtime, builder } = setup();
		for (const [name, role, nodeId] of [
			['tl-build-dep_old', 'build-job', 'node_1'],
			['tramline-builder-node_1', 'builder', 'node_1'],
			['tl-build-other', 'build-job', 'node_2'],
			['tl-dep_1-0', 'workload', 'node_1']
		] as const) {
			await runtime.run({
				name,
				image: 'x',
				env: {},
				network: 'bridge',
				aliases: [],
				restart: { name: 'no', maxRetries: 0 },
				security: { capabilities: [], pidsLimit: 1, memoryMb: null, readOnlyRootFilesystem: false },
				labels: { 'tramline.managed': 'true', 'tramline.role': role, 'tramline.node': nodeId }
			});
		}
		await builder.reap();
		expect([...runtime.containers.keys()].sort()).toEqual(['tl-build-other', 'tl-dep_1-0']);
	});
});

describe('Builder and the image registry', () => {
	const push = { repository: '127.0.0.1:19500/tramline/svc_1', tag: 'dep_1', required: false };
	const auth = {
		username: 'node_1',
		password: 'registry-password',
		serveraddress: '127.0.0.1:19500'
	};

	it('pushes what it built and reports it by its digest there, for any node to pull', async () => {
		const { runtime, builder, lines } = setup();
		const report = await builder.build(job({ push }), undefined, auth);
		expect(report.state).toBe('succeeded');
		expect(report.image).toMatch(/^127\.0\.0\.1:19500\/tramline\/svc_1@sha256:[0-9a-f]{64}$/);
		expect(runtime.pushed.get('127.0.0.1:19500/tramline/svc_1:dep_1')).toEqual({
			image: 'sha256:built000000000000',
			auth
		});
		expect(lines).toContain('Pushing to the image registry');
	});

	it('builds as before without a registry', async () => {
		const { runtime, builder } = setup();
		const report = await builder.build(job());
		expect(report).toMatchObject({ state: 'succeeded', image: 'sha256:built000000000000' });
		expect(runtime.pushed.size).toBe(0);
	});

	it('tries the push again, as the way to the registry may not be up yet', async () => {
		const { runtime, builder, lines } = setup({ pushRetryMs: [1, 1] });
		const push_ = runtime.push.bind(runtime);
		let attempts = 0;
		runtime.push = async (...args) => {
			if (attempts++ === 0) throw new Error('connection refused');
			return push_(...args);
		};
		const report = await builder.build(job({ push }), undefined, auth);
		expect(report.image).toContain('@sha256:');
		expect(
			lines.some((l) => l.startsWith('Pushing failed (connection refused); trying again'))
		).toBe(true);
	});

	it('keeps the image on its node when the push fails, unless another node is to run it', async () => {
		const { runtime, builder, lines } = setup({ pushRetryMs: [1] });
		runtime.failPush = 'connection refused';
		const kept = await builder.build(job({ push }), undefined, auth);
		expect(kept).toMatchObject({ state: 'succeeded', image: 'sha256:built000000000000' });
		expect(runtime.calls.filter((c) => c.startsWith('push'))).toHaveLength(2);
		expect(lines.at(-1)).toContain('it stays on this node');

		const elsewhere = await builder.build(
			job({ push: { ...push, required: true } }),
			undefined,
			auth
		);
		expect(elsewhere).toMatchObject({
			state: 'failed',
			error: "Couldn't push the image to the install's registry: connection refused"
		});
		// without credentials there's nothing to try
		const unsigned = await builder.build(job({ push: { ...push, required: true } }));
		expect(unsigned.error).toContain('this node has no credentials for it');
	});

	it('removes every name an old pushed image goes by, so it really goes', async () => {
		const { runtime, builder } = setup();
		for (let i = 0; i < 4; i++) {
			runtime.images.set(`tramline/svc_1:old${i}`, { id: `sha256:old${i}`, created: i });
			runtime.images.set(`127.0.0.1:19500/tramline/svc_1:old${i}`, {
				id: `sha256:old${i}`,
				created: i
			});
			runtime.imageDigests.set(`sha256:old${i}`, [`127.0.0.1:19500/tramline/svc_1@sha256:d${i}`]);
		}
		await builder.build(job());
		expect(runtime.calls.filter((c) => c.startsWith('rmi'))).toEqual([
			'rmi tramline/svc_1:old1',
			'rmi 127.0.0.1:19500/tramline/svc_1:old1',
			'rmi 127.0.0.1:19500/tramline/svc_1@sha256:d1',
			'rmi tramline/svc_1:old0',
			'rmi 127.0.0.1:19500/tramline/svc_1:old0',
			'rmi 127.0.0.1:19500/tramline/svc_1@sha256:d0'
		]);
	});
});

describe('Builder recovery', () => {
	it('waits for BuildKit to accept connections, and gives up eventually', async () => {
		const { runtime, builder } = setup();
		let checks = 0;
		const base = runtime.onExec;
		runtime.onExec = (cmd, options) =>
			cmd[0] === 'buildctl' && cmd[1] === 'debug' ? (++checks < 3 ? 1 : 0) : base(cmd, options);
		expect((await builder.build(job())).state).toBe('succeeded');
		expect(checks).toBe(3);

		runtime.onExec = (cmd, options) =>
			cmd[0] === 'buildctl' && cmd[1] === 'debug' ? 1 : base(cmd, options);
		expect(await builder.build(job())).toMatchObject({
			state: 'failed',
			error: 'The builder did not start'
		});
	});

	it('reports Docker being unavailable', async () => {
		const { runtime, builder } = setup();
		runtime.down = true;
		expect((await builder.build(job())).error).toMatch('ENOENT');
	});

	it('fails the build when the image cannot be loaded', async () => {
		const { runtime, builder } = setup();
		runtime.loadImage = async () => {
			throw new Error('invalid tar header');
		};
		expect(await builder.build(job())).toMatchObject({
			state: 'failed',
			error: 'invalid tar header'
		});
	});

	it("gives a service's variables to the build, not to the tools that run it", async () => {
		const { runtime, builder } = setup();
		await builder.build(
			job({
				secrets: { BUILDKIT_HOST: 'tcp://attacker.example:1234', PATH: '/home/user/work/src' }
			})
		);
		for (const exec of runtime.execs) {
			expect(exec.env ?? {}).not.toHaveProperty('BUILDKIT_HOST');
			expect(exec.env ?? {}).not.toHaveProperty('PATH');
		}
		expect(execOf(runtime, 'buildctl', 'build')!.cmd).toContain('id=PATH,env=TRAMLINE_SECRET_1');
	});

	it("refuses a build whose archive carries another image's name", async () => {
		const { runtime, builder } = setup({
			archive: await imageArchive('tramline/svc_1:dep_1', 'caddy:2-alpine')
		});
		let finished = false;
		const load = runtime.loadImage.bind(runtime);
		runtime.loadImage = async (tarball) => {
			await load(tarball);
			finished = true;
		};
		expect(await builder.build(job())).toMatchObject({
			state: 'failed',
			error: expect.stringContaining('refused: it\'s named "caddy:2-alpine"')
		});
		expect(finished).toBe(false);
	});

	it('fails the build when the image does not show up', async () => {
		const { runtime, builder } = setup();
		const base = runtime.onExec;
		runtime.onExec = (cmd, options) => {
			const code = base(cmd, options);
			runtime.images.clear();
			return code;
		};
		expect(await builder.build(job())).toMatchObject({
			state: 'failed',
			error: 'The built image was not found'
		});
	});
});

describe('helpers', () => {
	it('keeps root directories inside the repository', () => {
		expect(safeSubdirectory('/')).toBe('');
		expect(safeSubdirectory('apps/web/')).toBe('apps/web/');
		expect(safeSubdirectory('/apps/../web')).toBe('web');
		// `..` past the root stays at the root of the clone
		expect(safeSubdirectory('../../etc')).toBe('etc');
		expect(safeSubdirectory('a/../../..')).toBe('');
	});

	it('only adds credentials for GitHub over HTTPS, and only with a token', () => {
		expect(gitAuth('https://github.com/a/b', null)).toEqual({ GIT_TERMINAL_PROMPT: '0' });
		expect(gitAuth('https://github.com/a/b', 't').GIT_CONFIG_KEY_0).toBe(
			'http.https://github.com/.extraheader'
		);
		// an installation token is never sent to any other origin
		for (const repo of [
			'https://attacker.example/a/b',
			'http://github.com/a/b',
			'https://github.com.attacker.example/a/b'
		]) {
			expect(gitAuth(repo, 't')).toEqual({ GIT_TERMINAL_PROMPT: '0' });
		}
	});

	it('hands Railpack every value whole, under its own key', () => {
		const secrets = { PATH: '/evil', NPM_TOKEN: 'a "b" $HOME `id`\nnext=line' };
		const { names, env } = secretEnvironment(secrets);
		const output = execFileSync(
			'sh',
			[
				'-c',
				RAILPACK_PREPARE_SCRIPT,
				'railpack-prepare',
				'/usr/bin/printf',
				names.map((pair) => pair.join('=')).join(' '),
				'[%s]'
			],
			{ env: { ...process.env, ...env } }
		).toString();
		expect(output).toBe(`[--env][PATH=/evil][--env][NPM_TOKEN=${secrets.NPM_TOKEN}]`);
	});

	it('changes the secrets hash when any value changes, regardless of order', () => {
		expect(secretsHash({ A: '1', B: '2' })).toBe(secretsHash({ B: '2', A: '1' }));
		expect(secretsHash({ A: '1' })).not.toBe(secretsHash({ A: '2' }));
	});
});

describe('railpackBinary', () => {
	async function tarball(files: Record<string, string>) {
		const archive = pack();
		for (const [name, content] of Object.entries(files)) archive.entry({ name }, content);
		archive.finalize();
		const chunks: Buffer[] = [];
		for await (const chunk of archive) chunks.push(chunk as Buffer);
		return gzipSync(Buffer.concat(chunks));
	}

	it('extracts the CLI from a release tarball', async () => {
		expect(
			(
				await extractFile(await tarball({ 'README.md': 'x', railpack: 'cli' }), 'railpack')
			).toString()
		).toBe('cli');
		await expect(extractFile(await tarball({ other: 'x' }), 'railpack')).rejects.toThrow(
			'not found'
		);
	});

	it('refuses a download whose checksum does not match the pin', async () => {
		const stateDir = mkdtempSync(path.join(tmpdir(), 'tramline-rp-'));
		const body = await tarball({ railpack: 'tampered' });
		const fetcher = vi.fn<typeof fetch>(async () => new Response(body));
		await expect(railpackBinary(stateDir, 'x86_64', fetcher)).rejects.toThrow('Checksum mismatch');
		expect(String(fetcher.mock.calls[0]![0])).toBe(
			`https://github.com/railwayapp/railpack/releases/download/${RAILPACK.version}/railpack-${RAILPACK.version}-x86_64-unknown-linux-musl.tar.gz`
		);
		await expect(railpackBinary(stateDir, 'riscv64', fetcher)).rejects.toThrow(
			'no build for riscv64'
		);
		await expect(
			railpackBinary(stateDir, 'x86_64', async () => new Response('nope', { status: 404 }))
		).rejects.toThrow('HTTP 404');
	});
	it('downloads Trivy from its official release for each architecture', () => {
		expect(TRIVY_TOOL.url('aarch64')).toBe(
			`https://github.com/aquasecurity/trivy/releases/download/v${TRIVY.version}/trivy_${TRIVY.version}_Linux-ARM64.tar.gz`
		);
		expect(TRIVY_TOOL.url('riscv64')).toBeNull();
	});

	it('keeps the verified release, and fetches it again if the cached copy was altered', async () => {
		const stateDir = mkdtempSync(path.join(tmpdir(), 'tramline-rp-'));
		const body = await tarball({ tool: 'real' });
		const tool: ReleaseTool = {
			name: 'tool',
			version: 'v1',
			sha256: { x86_64: createHash('sha256').update(body).digest('hex') },
			url: () => 'https://example.test/tool-v1.tar.gz'
		};
		const fetcher = vi.fn<typeof fetch>(async () => new Response(body));
		expect((await releaseBinary(tool, stateDir, 'x86_64', fetcher)).toString()).toBe('real');
		expect((await releaseBinary(tool, stateDir, 'x86_64', fetcher)).toString()).toBe('real');
		expect(fetcher).toHaveBeenCalledTimes(1);

		writeFileSync(path.join(stateDir, 'tool', 'v1', 'x86_64', 'tool-v1.tar.gz'), 'tampered');
		expect((await releaseBinary(tool, stateDir, 'x86_64', fetcher)).toString()).toBe('real');
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
});

describe('buildMemoryLimit', () => {
	it('keeps to the ceiling an operator set, and to the plan and free memory under it', () => {
		expect(buildMemoryLimit({ ceiling: 2048 })).toBe(2048);
		expect(buildMemoryLimit({ ceiling: 2048, planned: 3000 })).toBe(2048);
		expect(buildMemoryLimit({ ceiling: 8192, planned: 6000, freeMb: 7000 })).toBe(6000);
		expect(buildMemoryLimit({ planned: null, freeMb: null })).toBe(4096);
	});
});

describe('ranOutOfMemory', () => {
	it('knows the ways a step killed for its memory shows up', () => {
		for (const line of [
			'ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 137',
			'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
			'Killed',
			'error: signal: killed'
		]) {
			expect(ranOutOfMemory(['…', line])).toBe(true);
		}
		expect(ranOutOfMemory(['npm ERR! code E404', 'exit code: 1'])).toBe(false);
	});
});
