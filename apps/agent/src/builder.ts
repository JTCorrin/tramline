import type { BuildReport, DesiredBuild, DesiredScan, ScanResult } from '@tramline/contracts';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
	BUILD_MEMORY_MB,
	BUILD_PIDS,
	BUILDKIT_STATE,
	buildMemoryLimit,
	cacheBudgetMb,
	cacheVolume,
	cancelled,
	CLONE_SCRIPT,
	failure,
	gitAuth,
	jobContainerName,
	KEEP_IMAGES,
	makeReport,
	MAX_DB_UPDATE_LINES,
	NEVER,
	outOfMemoryError,
	RAILPACK_PATH,
	ranOutOfMemory,
	RAILPACK_PREPARE_SCRIPT,
	refusal,
	refused,
	runTrivyScan,
	safeSubdirectory,
	SCAN_SCOPE,
	secretEnvironment,
	secretsHash,
	TOOLS,
	TRIVY_CACHE,
	TRIVY_PATH,
	WORK
} from './builder/helpers';
import { copyImageArchive, RefusedImage } from './builder/image-archive';
import { BUILDKIT_IMAGE, RAILPACK } from './pins';
import { RAILPACK_TOOL, releaseBinary, TRIVY_TOOL, type ReleaseTool } from './railpack';
import { LABELS, type ContainerRuntime, type RegistryAuth } from './runtime';
import { describe, scanError } from './scanner';

export {
	BUILD_MEMORY_MB,
	cacheVolume,
	CLONE_SCRIPT,
	gitAuth,
	jobContainerName,
	KEEP_IMAGES,
	cacheBudgetMb,
	RAILPACK_PREPARE_SCRIPT,
	refused,
	safeSubdirectory,
	secretsHash
};

/** Lines of a build's output kept, to see whether it ran out of memory. */
const OUTPUT_TAIL = 50;

/**
 * Pushing is tried again after these pauses: the way to the registry may not
 * be up yet on a new node, or a clean-up may be holding pushes off.
 */
export const PUSH_RETRY_MS = [5_000, 20_000];

export interface BuilderOptions {
	stateDir: string;
	nodeId: () => string;
	/** Build output, line by line, for the deployment's log. */
	onLine: (deploymentId: string, line: string) => void;
	fetcher?: typeof fetch;
	log?: (message: string) => void;
	/** Fetches a verified tool binary; tests pass a fake. */
	tools?: (tool: ReleaseTool, arch: string) => Promise<Buffer>;
	/** The most a build may use (`TRAMLINE_BUILD_MEMORY_MB`); `BUILD_MEMORY_MB` without it. */
	memoryMb?: number;
	/** Memory free on the node right now, which a build is kept within; null when it can't be read. */
	freeMemoryMb?: () => number | null;
	/** The disk Docker uses, to size the build cache by; null when it can't be read. */
	disk?: () => { usedMb: number; totalMb: number } | null;
	/** How long buildkitd gets to come up, polled every `readyPollMs`. */
	readyAttempts?: number;
	readyPollMs?: number;
	/** Waits until the node's firewall contains a builder; returns why not, if the node can't. */
	contained?: (container: string) => Promise<string | null>;
	/** A builder is gone. */
	released?: () => void;
	/** Pauses between push attempts; tests make them short. */
	pushRetryMs?: number[];
}

/**
 * Builds deployments from source inside one rootless BuildKit container per
 * job: clone → Railpack (or a Dockerfile) → image loaded into the local
 * Docker. Variables reach the build as BuildKit secrets, so BuildKit itself
 * never writes them into image layers, the plan or the logs.
 */
export class Builder {
	constructor(
		private runtime: ContainerRuntime,
		private options: BuilderOptions
	) {}

	/**
	 * Removes builders a previous run of the agent left behind (a build cut
	 * short by a restart), and the single shared builder older agents used.
	 */
	async reap() {
		const nodeId = this.options.nodeId();
		for (const container of await this.runtime.list()) {
			const role = container.labels[LABELS.role];
			if (container.labels[LABELS.node] !== nodeId) continue;
			if (role === 'build-job' || role === 'builder') await this.runtime.remove(container.name);
		}
	}

	/**
	 * Builds a deployment in a builder of its own. Aborting `signal` removes
	 * that builder, which stops everything running in it.
	 */
	async build(
		job: DesiredBuild,
		signal: AbortSignal = NEVER,
		registry?: RegistryAuth
	): Promise<BuildReport> {
		return cancelled(await this.#build(job, signal, registry), signal);
	}

	async #build(
		job: DesiredBuild,
		signal: AbortSignal,
		registry: RegistryAuth | undefined
	): Promise<BuildReport> {
		const name = jobContainerName(job.deploymentId);
		const report = (state: BuildReport['state'], extra: Partial<BuildReport> = {}) =>
			makeReport(job.deploymentId, state, extra);
		// the last lines of output, to tell a build that ran out of memory from one that failed
		const tail: string[] = [];
		const say = (line: string) => {
			tail.push(line);
			if (tail.length > OUTPUT_TAIL) tail.shift();
			this.options.onLine(job.deploymentId, line);
		};
		const work = WORK;
		let commit: string | null = null;
		const stop = this.#stopOnAbort(name, signal);
		let started = false;
		const memoryMb = this.#memoryLimit(job.memoryMb);
		// a step killed for its memory reports that, not just that the build failed
		const failed = async (error: string) =>
			report('failed', {
				commit,
				error: (await this.#ranOutOfMemory(name, tail)) ? outOfMemoryError(memoryMb) : error
			});

		try {
			say(`Building with up to ${memoryMb} MB of memory`);
			await this.#prepare(name, job.organizationId, memoryMb, signal, job.scan !== 'off', say);
			started = true;
			// its steps are the repository's own code, so nothing of it runs before this
			const uncontained = await this.options.contained?.(name);
			if (uncontained) say(`This build isn't contained: ${uncontained}`);
			if (signal.aborted) throw signal.reason;
			const run = (cmd: string[], env?: Record<string, string>, stdout?: NodeJS.WritableStream) =>
				this.runtime.execStream(name, cmd, { env, stdout, onLine: (_, line) => say(line) });

			await run(['mkdir', '-p', `${work}/plan`]);

			// 1. source
			say(`Cloning ${job.repo} (${job.commit ?? job.ref})`);
			const output: string[] = [];
			const clone = await this.runtime.execStream(name, ['sh', '-c', CLONE_SCRIPT], {
				env: {
					...gitAuth(job.repo, job.token),
					REPO: job.repo,
					REF: job.commit ?? job.ref,
					DIR: `${work}/src`
				},
				onLine: (_, line) => (/^[0-9a-f]{40}$/.test(line) ? output.push(line) : say(line))
			});
			if (clone !== 0)
				return report('failed', { error: `Could not fetch ${job.ref} from ${job.repo}` });
			commit = output.at(-1) ?? null;
			if (commit) say(`Checked out ${commit.slice(0, 7)}`);

			const context = path.posix.join(work, 'src', safeSubdirectory(job.rootDirectory));
			const safeDockerfile = safeSubdirectory(job.dockerfilePath ?? 'Dockerfile');
			if (!safeDockerfile || safeDockerfile.endsWith('/')) {
				return report('failed', { commit, error: 'Invalid Dockerfile path' });
			}
			const dockerfile = path.posix.join(context, safeDockerfile);
			const useDockerfile =
				job.builder === 'dockerfile' || (await run(['test', '-f', dockerfile])) === 0;

			// secrets are named on the command line, but their values only ever travel in the build's environment
			const secrets = secretEnvironment(job.secrets);
			const secretFlags = secrets.names.flatMap(([key, variable]) => [
				'--secret',
				`id=${key},env=${variable}`
			]);
			const scanning = job.scan !== 'off';
			const tarball = `${work}/image.tar`;
			// scanned images are written to a file first, so a blocked image never reaches Docker
			const outputFlags = [
				'--output',
				`type=docker,name=${job.image}${scanning ? `,dest=${tarball}` : ''}`
			];
			let buildctl: string[];

			// 2. plan
			if (useDockerfile) {
				say(`Building with ${path.posix.relative(context, dockerfile)}`);
				buildctl = [
					'buildctl',
					'build',
					'--progress=plain',
					'--frontend=dockerfile.v0',
					'--local',
					`context=${context}`,
					'--local',
					`dockerfile=${path.posix.dirname(dockerfile)}`,
					'--opt',
					`filename=${path.posix.basename(dockerfile)}`,
					...secretFlags,
					...outputFlags
				];
			} else {
				say(`Building with Railpack ${RAILPACK.version}`);
				const prepareArgs = [
					'prepare',
					context,
					'--plan-out',
					`${work}/plan/railpack-plan.json`,
					'--info-out',
					`${work}/plan/railpack-info.json`,
					...(job.buildCommand ? ['--build-cmd', job.buildCommand] : []),
					...(job.startCommand ? ['--start-cmd', job.startCommand] : [])
				];
				// Keep secret values out of docker exec's command line: pass them in env and
				// expand them into `--env KEY=VALUE` inside the builder container.
				const prepare = [
					'sh',
					'-c',
					RAILPACK_PREPARE_SCRIPT,
					'railpack-prepare',
					RAILPACK_PATH,
					secrets.names.map((pair) => pair.join('=')).join(' '),
					...prepareArgs
				];
				let planned = await run(prepare, secrets.env);
				if (planned === 75) planned = await run(prepare, secrets.env); // transient, e.g. a download failed
				if (planned !== 0) return failed('Railpack could not plan this app');
				buildctl = [
					'buildctl',
					'build',
					'--progress=plain',
					'--frontend=gateway.v0',
					'--opt',
					`source=${RAILPACK.frontend}`,
					'--local',
					`context=${context}`,
					'--local',
					`dockerfile=${work}/plan`,
					'--opt',
					`build-arg:cache-key=${job.serviceId}`,
					'--opt',
					`build-arg:secrets-hash=${secretsHash(job.secrets)}`,
					...secretFlags,
					...outputFlags
				];
			}

			// 3. build into the local Docker; a scanned image goes through a file first,
			// so one that's refused never reaches Docker
			let scan: ScanResult | null = null;
			if (scanning) {
				if ((await run(buildctl, secrets.env)) !== 0)
					return failed('The build failed; see the build log');
				scan = await runTrivyScan(this.runtime, name, ['--input', tarball], job.scan, work, say);
				if (refused(scan, job.scan))
					return report('failed', { commit, scan, error: refusal(scan) });
				if (
					(await this.#load(job.image, (stdout) => run(['cat', tarball], undefined, stdout))) !== 0
				)
					throw new Error('Could not load the built image');
			} else {
				const built = await this.#load(job.image, (stdout) => run(buildctl, secrets.env, stdout));
				if (built !== 0) return failed('The build failed; see the build log');
			}

			if (signal.aborted) throw signal.reason;
			const image = await this.runtime.imageId(job.image);
			if (!image) return report('failed', { commit, error: 'The built image was not found' });
			say(`Built ${image.slice(7, 19)}`);
			// in the registry, any node can pull it by its digest
			let reference = image;
			if (job.push) {
				const pushed = await this.#push(job, image, registry, signal, say);
				if (pushed.digest) reference = `${job.push.repository}@${pushed.digest}`;
				else if (job.push.required) {
					return report('failed', {
						commit,
						scan,
						error: `Couldn't push the image to the install's registry: ${pushed.error}`
					});
				} else
					say(`Couldn't push the image to the registry (${pushed.error}); it stays on this node`);
			}
			await this.#collect(job);
			return report('succeeded', { image: reference, commit, scan });
		} catch (error) {
			return report('failed', { commit, error: failure(error, signal) });
		} finally {
			if (started && !signal.aborted) await this.#prune(name);
			await stop();
			this.options.released?.();
		}
	}

	/**
	 * Pushes the built image to the install's registry, trying again a couple
	 * of times. Returns its digest there, or why it couldn't.
	 */
	async #push(
		job: DesiredBuild,
		image: string,
		registry: RegistryAuth | undefined,
		signal: AbortSignal,
		say: (line: string) => void
	): Promise<{ digest: string; error?: undefined } | { digest?: undefined; error: string }> {
		const push = job.push!;
		if (!registry) return { error: 'this node has no credentials for it' };
		const pauses = this.options.pushRetryMs ?? PUSH_RETRY_MS;
		say(`Pushing to the image registry`);
		let error = '';
		for (let attempt = 0; attempt <= pauses.length; attempt++) {
			if (signal.aborted) throw signal.reason;
			try {
				const digest = await this.runtime.push(image, push.repository, push.tag, registry);
				say(`Pushed ${push.repository}@${digest.slice(0, 19)}`);
				return { digest };
			} catch (e) {
				error = e instanceof Error ? e.message : String(e);
				const pause = pauses[attempt];
				if (pause === undefined) break;
				say(`Pushing failed (${error}); trying again in ${Math.round(pause / 1000)}s`);
				await new Promise((resolve) => setTimeout(resolve, pause));
			}
		}
		return { error };
	}

	/**
	 * Trims the organization's build cache to its budget, oldest first, while
	 * the builder is still up: BuildKit never does by itself, so it would grow
	 * with every build until the disk filled.
	 */
	async #prune(name: string) {
		const budget = cacheBudgetMb(this.options.disk?.() ?? null);
		try {
			const code = await this.runtime.execStream(
				name,
				['buildctl', 'prune', '--keep-storage', String(budget)],
				{ onLine: () => {} }
			);
			if (code !== 0) this.options.log?.(`pruning the build cache exited ${code}`);
		} catch (error) {
			this.options.log?.(
				`pruning the build cache failed: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}

	/**
	 * Pulls a registry image and scans that exact digest before it runs. Trivy
	 * fetches the image from the registry itself, so the builder never needs
	 * access to the Docker socket.
	 */
	async scanImage(job: DesiredScan, signal: AbortSignal = NEVER): Promise<BuildReport> {
		return cancelled(await this.#scanImage(job, signal), signal);
	}

	async #scanImage(job: DesiredScan, signal: AbortSignal): Promise<BuildReport> {
		const name = jobContainerName(job.deploymentId);
		const say = (line: string) => this.options.onLine(job.deploymentId, line);
		const work = WORK;
		const stop = this.#stopOnAbort(name, signal);
		const report = (state: BuildReport['state'], extra: Partial<BuildReport> = {}) =>
			makeReport(job.deploymentId, state, extra);
		try {
			await this.#prepare(name, SCAN_SCOPE, this.#memoryLimit(null), signal, true, say);
			say(`Pulling ${job.image}`);
			await this.runtime.pull(job.image);
			// the digest pins the deployment to exactly what was scanned
			const digest = await this.runtime.repoDigest(job.image);
			if (!digest) {
				const scan = scanError('the image has no registry digest to scan');
				say(describe(scan));
				return refused(scan, job.scan)
					? report('failed', { scan, error: refusal(scan) })
					: report('succeeded', { image: job.image, scan });
			}
			await this.runtime.execStream(name, ['mkdir', '-p', work], { onLine: () => {} });
			const scan = await runTrivyScan(
				this.runtime,
				name,
				['--image-src', 'remote', digest],
				job.scan,
				work,
				say
			);
			if (signal.aborted) throw signal.reason;
			return refused(scan, job.scan)
				? report('failed', { scan, error: refusal(scan) })
				: report('succeeded', { image: digest, scan });
		} catch (error) {
			return report('failed', { error: failure(error, signal) });
		} finally {
			await stop();
		}
	}

	/**
	 * Streams an image tarball written by a builder command into Docker, and
	 * returns the command's exit code. Only `image` gets in, whatever names the
	 * tarball asks for: see `copyImageArchive`.
	 */
	async #load(image: string, produce: (stdout: NodeJS.WritableStream) => Promise<number>) {
		const tarball = new PassThrough();
		const checked = new PassThrough();
		const loaded = this.runtime.loadImage(checked);
		const copied = copyImageArchive(tarball, checked, image);
		// Docker's own error says more than the copy it cut off; a refusal comes before both
		const done = Promise.allSettled([copied, loaded]).then(([copy, load]) => {
			if (copy.status === 'rejected' && copy.reason instanceof RefusedImage) throw copy.reason;
			if (load.status === 'rejected') throw load.reason;
			if (copy.status === 'rejected') throw copy.reason;
		});
		done.catch(() => {}); // handled below, once the command has finished
		// the exec's output stream ends `tarball` once everything is flushed; ending it here
		// instead would cut off data still buffered for a slower `docker load`
		const code = await produce(tarball);
		await done.catch((error) => {
			if (code === 0) throw error;
		});
		return code;
	}

	/** The memory a job's builder gets: its plan, kept within the ceiling and what's free now. */
	#memoryLimit(planned: number | null | undefined) {
		return buildMemoryLimit({
			planned,
			ceiling: this.options.memoryMb,
			freeMb: this.options.freeMemoryMb?.() ?? null
		});
	}

	/**
	 * Whether a failed build ran out of memory: its output says a step was
	 * killed, or Docker saw the kernel kill something in the builder for it.
	 */
	async #ranOutOfMemory(name: string, tail: string[]) {
		if (ranOutOfMemory(tail)) return true;
		return this.runtime.oomKilled(name).catch(() => false);
	}

	/** Removes the job's builder when `signal` aborts; the returned function removes it anyway. */
	#stopOnAbort(name: string, signal: AbortSignal) {
		const remove = () => this.runtime.remove(name).catch(() => {});
		signal.addEventListener('abort', remove, { once: true });
		return async () => {
			signal.removeEventListener('abort', remove);
			await remove();
		};
	}

	/**
	 * Starts a fresh builder for one job: rootless BuildKit with its process
	 * sandbox on, so build steps run in containers of their own and can't see
	 * or touch the builder, its tools or another job. The cache volume is the
	 * organization's. Railpack and Trivy are installed on it once per version.
	 */
	async #prepare(
		name: string,
		scope: string,
		memoryMb: number,
		signal: AbortSignal,
		scanning: boolean,
		say: (line: string) => void
	) {
		const nodeId = this.options.nodeId();
		if (signal.aborted) throw signal.reason;
		await this.runtime.remove(name);
		if (!(await this.runtime.hasImage(BUILDKIT_IMAGE))) await this.runtime.pull(BUILDKIT_IMAGE);
		await this.runtime.run({
			name,
			image: BUILDKIT_IMAGE,
			env: {},
			network: 'bridge',
			aliases: [],
			restart: { name: 'no', maxRetries: 0 },
			volumes: [{ name: cacheVolume(nodeId, scope), target: BUILDKIT_STATE }],
			// rootless BuildKit runs as uid 1000 and is never --privileged. Its user namespace needs
			// setuid helpers and relaxed seccomp/AppArmor profiles, and its process sandbox needs
			// /proc unmasked (BuildKit's documented way to run rootless with the sandbox)
			security: {
				capabilities: 'docker-default',
				pidsLimit: BUILD_PIDS,
				memoryMb,
				readOnlyRootFilesystem: false,
				noNewPrivileges: false,
				unconfined: true,
				unmaskSystemPaths: true
			},
			labels: {
				[LABELS.managed]: 'true',
				[LABELS.node]: nodeId,
				[LABELS.role]: 'build-job'
			}
		});
		const arch = await this.runtime.arch();
		await this.#install(name, RAILPACK_TOOL, RAILPACK_PATH, arch);
		if (scanning) {
			await this.#install(name, TRIVY_TOOL, TRIVY_PATH, arch);
			await this.#updateDatabase(name, say);
		}
		// buildkitd takes a moment to accept connections after the container starts
		for (let attempt = 0; attempt < (this.options.readyAttempts ?? 60); attempt++) {
			if (signal.aborted) throw signal.reason;
			const ready = await this.runtime.execStream(name, ['buildctl', 'debug', 'workers'], {
				onLine: () => {}
			});
			if (ready === 0) return;
			await new Promise((resolve) => setTimeout(resolve, this.options.readyPollMs ?? 500));
		}
		throw new Error('The builder did not start');
	}

	#tool(tool: ReleaseTool, arch: string) {
		return this.options.tools
			? this.options.tools(tool, arch)
			: releaseBinary(tool, this.options.stateDir, arch, this.options.fetcher);
	}

	/** Puts a tool on the cache volume unless this version is already there. */
	async #install(name: string, tool: ReleaseTool, target: string, arch: string) {
		if ((await this.runtime.execStream(name, ['test', '-x', target], { onLine: () => {} })) === 0) {
			return;
		}
		await this.runtime.execStream(name, ['mkdir', '-p', TOOLS], { onLine: () => {} });
		await this.runtime.putFile(name, target, await this.#tool(tool, arch), 0o755);
	}

	/**
	 * Fetches Trivy's vulnerability database when it's missing or stale. A
	 * failure is only logged: the scan then reports what it can.
	 */
	async #updateDatabase(name: string, say: (line: string) => void) {
		const output: string[] = [];
		const code = await this.runtime.execStream(
			name,
			[
				TRIVY_PATH,
				'image',
				'--download-db-only',
				'--cache-dir',
				TRIVY_CACHE,
				'--skip-version-check'
			],
			{
				env: { TRIVY_NO_PROGRESS: 'true' },
				onLine: (_, line) => {
					output.push(line);
					if (output.length > MAX_DB_UPDATE_LINES) output.shift();
				}
			}
		);
		if (code !== 0) {
			const reason = output.at(-1) ?? `exit ${code}`;
			say(`Could not update Trivy's vulnerability database: ${reason}`);
			this.options.log?.(`Could not download Trivy's vulnerability database: ${reason}`);
		}
	}

	/**
	 * Removes older built images of the service, keeping the newest few. One
	 * pushed to the registry goes by its name there too, so each of its names
	 * is removed (the image goes with the last).
	 */
	async #collect(job: DesiredBuild) {
		const repository = job.image.split(':')[0]!;
		const images = await this.runtime.listImages(repository);
		for (const image of images.slice(KEEP_IMAGES)) {
			const names = [...image.tags, ...image.digests];
			if (names.length <= 1) await this.runtime.removeImage(image.id);
			else for (const name of names) await this.runtime.removeImage(name);
		}
	}
}
