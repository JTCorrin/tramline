import type { DesiredControlPlaneUpdate, JobReport } from '@tramline/contracts';
import type Docker from 'dockerode';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ContainerRuntime } from './runtime';
import { HELPER_NAME, recreateSpec, STABLE_MS, type OwnImage } from './self-update';

/**
 * Updating the control plane to a release, which only the agent Docker
 * Compose runs next to it can do: the control plane has no Docker socket.
 *
 * 1. Pull both of the release's images, pinned by digest, while the old
 *    control plane keeps running.
 * 2. Stop the control plane, copy its database aside (with the old image, which
 *    can write to the data volume; this agent can't), and start the new one in
 *    its place: same name, settings, volume and network aliases.
 * 3. If it isn't healthy within a few minutes, put the database copy back and
 *    start the old one again.
 * 4. Then update this agent to the release's agent, through the same helper an
 *    agent's own update uses.
 *
 * The outcome is kept in the state volume, so the agent that runs afterwards
 * reports it once the control plane is back.
 */

/** How long the new control plane has to become healthy (migrations run as it starts). */
export const HEALTHY_MS = 5 * 60_000;
const PULL_DEADLINE_MS = 10 * 60_000;

interface UpdateRecord {
	id: string;
	version: string;
	state: 'running' | 'restarting' | 'succeeded' | 'failed';
	detail?: string | null;
	error?: string | null;
	/** While the agent restarts: the image it ran before, and the one it should come back on. */
	fromImage?: string;
	toImage?: string;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const statusCode = (error: unknown) => (error as { statusCode?: number })?.statusCode;

export class ControlPlaneUpdater {
	#record: UpdateRecord | null;
	#file: string;
	#log: (message: string) => void;

	constructor(
		private runtime: Pick<ContainerRuntime, 'pull' | 'run' | 'remove'>,
		private docker: Docker,
		private options: {
			stateDir: string;
			/** This agent's own container; it must be one Compose runs. */
			self: OwnImage & { compose: string };
			log?: (message: string) => void;
			healthyMs?: number;
			/** How long each image may take to pull (10 minutes). */
			pullDeadlineMs?: number;
			/** How long the updated agent waits before calling the update done. */
			settleMs?: number;
		}
	) {
		this.#file = path.join(options.stateDir, 'control-plane-update.json');
		this.#log = options.log ?? ((message) => console.log(`[agent] ${message}`));
		this.#record = this.#load();
		this.#resume();
	}

	get report(): JobReport | null {
		const r = this.#record;
		if (!r) return null;
		return {
			id: r.id,
			state: r.state === 'restarting' ? 'running' : r.state,
			size: null,
			error: r.error ?? null,
			detail: r.detail ?? null
		};
	}

	/** Starts the update the control plane asks for, unless it already ran. */
	want(update: DesiredControlPlaneUpdate | null | undefined) {
		if (!update || update.id === this.#record?.id) return;
		this.#save({
			id: update.id,
			version: update.version,
			state: 'running',
			detail: `Pulling Tramline ${update.version}`
		});
		void this.#run(update).catch((error) => {
			this.#log(`control plane update ${update.id} failed: ${errorMessage(error)}`);
			this.#save({
				id: update.id,
				version: update.version,
				state: 'failed',
				error: errorMessage(error).slice(0, 2000)
			});
		});
	}

	#resume() {
		const r = this.#record;
		if (r?.state === 'running') {
			this.#save({
				...r,
				state: 'failed',
				error: 'The agent restarted before the update finished'
			});
		} else if (r?.state === 'restarting') {
			if (r.toImage && this.options.self.id === r.toImage) {
				setTimeout(
					() => {
						if (this.#record?.id !== r.id) return;
						this.#save({
							...r,
							state: 'succeeded',
							detail: `Updated to ${r.version}`
						});
						this.#log(`updated to ${r.version}`);
					},
					this.options.settleMs ?? STABLE_MS + 5_000
				).unref();
			} else {
				this.#save({
					...r,
					state: 'failed',
					error: `The control plane is on ${r.version}, but its agent didn't stay up on the new image, so the previous agent is running again`
				});
			}
		}
	}

	async #run(update: DesiredControlPlaneUpdate) {
		const { self } = this.options;
		const web = await this.docker
			.getContainer(update.container)
			.inspect()
			.catch(() => {
				throw new Error(
					`The control plane's container (${update.container.slice(0, 12)}) isn't on this machine`
				);
			});
		const project = web.Config.Labels?.['com.docker.compose.project'];
		if (project !== self.compose) {
			throw new Error(
				`The control plane's container isn't in this agent's Docker Compose project (${self.compose}), so it's left alone`
			);
		}

		const refused = refusedImages(self.reference, update);
		if (refused) throw new Error(refused);

		this.#log(`control plane update ${update.id}: pulling ${update.version}`);
		for (const image of [update.web, update.agent]) await this.#pull(image);
		const webImage = await this.#name(update.web, web.Config.Image, update.version);
		const agentImage = await this.#name(update.agent, self.reference, update.version);

		if (webImage.id !== web.Image) {
			this.#save({
				id: update.id,
				version: update.version,
				state: 'running',
				detail: `Restarting the control plane on ${update.version}`
			});
			this.#log(`control plane update ${update.id}: restarting the control plane`);
			await swapControlPlane(this.docker, web, webImage.reference, update.version, {
				healthyMs: this.options.healthyMs,
				log: this.#log
			});
		}

		if (agentImage.id === self.id) {
			this.#save({
				id: update.id,
				version: update.version,
				state: 'succeeded',
				detail: `Updated to ${update.version}`
			});
			return;
		}
		this.#save({
			id: update.id,
			version: update.version,
			state: 'restarting',
			detail: `Restarting the agent on ${update.version}`,
			fromImage: self.id,
			toImage: agentImage.id
		});
		this.#log(`control plane update ${update.id}: restarting the agent`);
		await this.runtime.remove(HELPER_NAME);
		await this.runtime.run({
			name: HELPER_NAME,
			image: agentImage.id,
			cmd: ['update', self.containerId, agentImage.id],
			env: {},
			labels: {},
			network: 'none',
			aliases: [],
			restart: { name: 'no', maxRetries: 0 },
			binds: [self.socketBind],
			autoRemove: true,
			security: { capabilities: [], pidsLimit: 64, memoryMb: 128, readOnlyRootFilesystem: true }
		});
	}

	async #pull(image: string) {
		const deadline = this.options.pullDeadlineMs ?? PULL_DEADLINE_MS;
		await Promise.race([
			this.runtime.pull(image),
			sleep(deadline, undefined, { ref: false }).then(() => {
				throw new Error(`Pulling ${image} took over ${Math.round(deadline / 60_000)} minutes`);
			})
		]);
	}

	/**
	 * Names a pulled image (`repo@sha256:…`) `repo:<version>`, and also by the
	 * name the old container ran, when that's the same repository's `latest`:
	 * so a later `docker compose up` finds the release under the name it uses,
	 * rather than going back to the old image.
	 */
	async #name(pinned: string, oldReference: string, version: string) {
		const image = this.docker.getImage(pinned);
		const { Id: id } = await image.inspect();
		const repo = pinned.slice(0, pinned.indexOf('@'));
		await image.tag({ repo, tag: version });
		if (oldReference === `${repo}:latest`) {
			await image.tag({ repo, tag: 'latest' });
			return { id, reference: oldReference };
		}
		return { id, reference: `${repo}:${version}` };
	}

	#load(): UpdateRecord | null {
		try {
			return JSON.parse(readFileSync(this.#file, 'utf8')) as UpdateRecord;
		} catch {
			return null;
		}
	}

	#save(record: UpdateRecord) {
		this.#record = record;
		writeFileSync(`${this.#file}.tmp`, JSON.stringify(record));
		renameSync(`${this.#file}.tmp`, this.#file);
	}
}

/** Where Tramline publishes its agent. */
const PUBLISHED_AGENT = 'ghcr.io/jtcorrin/tramline-agent';

/** `ghcr.io/acme/tramline-agent` in `ghcr.io/acme/tramline-agent:0.2.0`. */
const repositoryOf = (reference: string) => reference.replace(/@.*$/, '').replace(/:[^/:]*$/, '');

/**
 * Why an update's images aren't ones to run, or null when they are. The agent
 * can do anything on this machine and the control plane can't, so it doesn't
 * take the control plane's word for where they come from: the agent's must be
 * from the repository it was itself started from, and the control plane's from
 * the same owner. One built here only updates to Tramline's own.
 */
export function refusedImages(
	own: string,
	update: Pick<DesiredControlPlaneUpdate, 'web' | 'agent'>
): string | null {
	const repository = repositoryOf(own);
	const published = /^[^/]*[.:][^/]*\/.+\//.test(repository) ? repository : PUBLISHED_AGENT;
	const owner = published.slice(0, published.lastIndexOf('/') + 1);
	if (repositoryOf(update.agent) !== published) {
		return `The update's agent image is ${repositoryOf(update.agent)}, but this one is from ${published}. To change where images come from, change them in docker-compose.yml.`;
	}
	if (!repositoryOf(update.web).startsWith(owner)) {
		return `The update's image is ${repositoryOf(update.web)}, which isn't from ${owner.slice(0, -1)} like this agent's`;
	}
	return null;
}

type ContainerInfo = Awaited<ReturnType<Docker.Container['inspect']>>;
type ImageConfig = Parameters<typeof recreateSpec>[1] & { Healthcheck?: unknown };

/**
 * The new control plane's container: as an agent's (`recreateSpec`), plus
 * what Compose set that an agent doesn't need: its network aliases (the agent
 * reaches it as `web`), its ports and its health check.
 */
export function controlPlaneSpec(
	old: Pick<ContainerInfo, 'Id' | 'Name' | 'Config' | 'HostConfig' | 'NetworkSettings'>,
	oldImage: ImageConfig,
	image: string
): Docker.ContainerCreateOptions {
	const endpoints: Record<string, { Aliases: string[] }> = {};
	for (const [network, endpoint] of Object.entries(old.NetworkSettings?.Networks ?? {})) {
		// Docker adds the container's short ID itself
		endpoints[network] = {
			Aliases: ((endpoint.Aliases ?? []) as string[]).filter((alias) => !old.Id.startsWith(alias))
		};
	}
	const healthcheck = old.Config.Healthcheck;
	return {
		...recreateSpec(old, oldImage, image),
		...(old.Config.ExposedPorts ? { ExposedPorts: old.Config.ExposedPorts } : {}),
		...(healthcheck && JSON.stringify(healthcheck) !== JSON.stringify(oldImage.Healthcheck)
			? { Healthcheck: healthcheck }
			: {}),
		NetworkingConfig: { EndpointsConfig: endpoints }
	};
}

/**
 * Copies the database aside (`backup`) or back (`restore`), with its WAL
 * files, using the old control plane's image and volume while it's stopped.
 */
const DATA_SCRIPT = `set -eu
mode="$1"; db="$2"; dir="$3"; base="$(basename "$db")"
if [ "$mode" = backup ]; then
  mkdir -p "$dir"
  for s in "" -wal -shm; do
    if [ -f "$db$s" ]; then cp -p "$db$s" "$dir/$base$s"; fi
  done
  [ -f "$dir/$base" ]
else
  [ -f "$dir/$base" ]
  for s in "" -wal -shm; do
    rm -f "$db$s"
    if [ -f "$dir/$base$s" ]; then cp -p "$dir/$base$s" "$db$s"; fi
  done
fi`;

async function dataJob(
	docker: Docker,
	old: ContainerInfo,
	mode: 'backup' | 'restore',
	db: string,
	dir: string
) {
	const job = await docker.createContainer({
		Image: old.Image,
		...(old.Config.User ? { User: old.Config.User } : {}),
		Entrypoint: ['sh', '-c', DATA_SCRIPT],
		Cmd: ['data', mode, db, dir],
		Labels: {},
		HostConfig: {
			Binds: old.HostConfig.Binds,
			Mounts: old.HostConfig.Mounts,
			NetworkMode: 'none',
			CapDrop: ['ALL'],
			SecurityOpt: ['no-new-privileges:true']
		}
	});
	try {
		await job.start();
		const { StatusCode } = (await job.wait()) as { StatusCode: number };
		if (StatusCode !== 0) {
			throw new Error(
				mode === 'backup'
					? `Copying the database aside failed (exit code ${StatusCode})`
					: `Putting the database back failed (exit code ${StatusCode}); the copy is in ${dir}`
			);
		}
	} finally {
		await job.remove({ force: true }).catch(() => {});
	}
}

/**
 * Docker's log stream: frames of an 8-byte header (stream, 3 zero bytes, a
 * big-endian length) and then that many bytes. Text without headers (a TTY)
 * is returned as it is.
 */
export function demuxLogs(raw: Buffer) {
	const parts: Buffer[] = [];
	let at = 0;
	while (at + 8 <= raw.length && raw[at]! <= 2 && raw.readUIntBE(at + 1, 3) === 0) {
		const size = raw.readUInt32BE(at + 4);
		parts.push(raw.subarray(at + 8, at + 8 + size));
		at += 8 + size;
	}
	return at === 0 ? raw.toString('utf8') : Buffer.concat(parts).toString('utf8');
}

/** The last lines the new control plane logged, for the error. */
async function lastLines(container: Docker.Container) {
	try {
		const raw = (await container.logs({
			stdout: true,
			stderr: true,
			tail: 12
		})) as unknown as Buffer;
		const text = demuxLogs(raw).trim();
		return text ? `\n${text.slice(-1500)}` : '';
	} catch {
		return '';
	}
}

/**
 * Swaps the control plane's container for one on `image`, keeping its
 * database as it was if the new one isn't healthy within `healthyMs`.
 * Returns where the copy of the database was kept.
 */
export async function swapControlPlane(
	docker: Docker,
	old: ContainerInfo,
	image: string,
	version: string,
	{
		healthyMs = HEALTHY_MS,
		stableMs = STABLE_MS,
		pollMs = 2_000,
		log = (m: string) => console.log(`[agent] ${m}`),
		now = () => new Date()
	}: {
		healthyMs?: number;
		stableMs?: number;
		pollMs?: number;
		log?: (m: string) => void;
		now?: () => Date;
	} = {}
) {
	const oldContainer = docker.getContainer(old.Id);
	const oldImage = await docker.getImage(old.Image).inspect();
	const spec = controlPlaneSpec(old, oldImage.Config as ImageConfig, image);
	const name = spec.name!;
	const aside = `${name}-previous`;
	const env = Object.fromEntries((old.Config.Env ?? []).map((e) => e.split(/=(.*)/s, 2)));
	const db = env.TRAMLINE_DATABASE_PATH || '/data/tramline.db';
	const stamp = now().toISOString().replace(/[:.]/g, '-');
	const copy = path.posix.join(path.posix.dirname(db), 'backups', `before-${version}-${stamp}`);

	// left by an earlier swap that was cut short
	await docker
		.getContainer(aside)
		.inspect()
		.then((stale) =>
			stale.Id === old.Id ? null : docker.getContainer(stale.Id).remove({ force: true })
		)
		.catch(() => {});

	log(`stopping ${name}`);
	await oldContainer.rename({ name: aside });
	try {
		await oldContainer.stop({ t: 30 });
	} catch (error) {
		if (statusCode(error) !== 304) {
			await oldContainer.rename({ name }).catch(() => {});
			throw error;
		}
	}

	let copied = false;
	let created: Docker.Container | null = null;
	try {
		await dataJob(docker, old, 'backup', db, copy);
		copied = true;
		log(`copied the database to ${copy}`);
		created = await docker.createContainer(spec);
		await created.start();
		log(`started ${name} on ${version}; waiting for it to be healthy`);
		const started = Date.now();
		for (;;) {
			await sleep(pollMs);
			const state = await created.inspect();
			const waited = Date.now() - started;
			if (!state.State.Running || state.RestartCount > 0) {
				throw new Error(
					`Tramline ${version} stopped (exit code ${state.State.ExitCode})${await lastLines(created)}`
				);
			}
			const health = state.State.Health?.Status;
			if (health === 'healthy' || (!health && waited >= stableMs)) break;
			if (health === 'unhealthy') {
				throw new Error(`Tramline ${version} is unhealthy${await lastLines(created)}`);
			}
			if (waited >= healthyMs) {
				throw new Error(
					`Tramline ${version} wasn't healthy within ${Math.round(healthyMs / 60_000)} minutes${await lastLines(created)}`
				);
			}
		}
	} catch (error) {
		log(`${errorMessage(error).split('\n')[0]}; going back to the previous version`);
		if (created) await created.remove({ force: true }).catch(() => {});
		let restored = '';
		if (copied) {
			try {
				await dataJob(docker, old, 'restore', db, copy);
				restored = ', with its database as it was before the update';
			} catch (restoreError) {
				restored = `. ${errorMessage(restoreError)}`;
			}
		}
		await oldContainer.rename({ name });
		await oldContainer.start();
		throw new Error(`${errorMessage(error)}\nThe previous version is running again${restored}.`, {
			cause: error
		});
	}
	await oldContainer.remove({ force: true });
	log(`control plane on ${version}`);
	return copy;
}
