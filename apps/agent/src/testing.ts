import type { DesiredContainer, DesiredState } from '@tramline/contracts';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pack } from 'tar-stream';
import type {
	ContainerRuntime,
	ContainerStats,
	ExecStreamOptions,
	ManagedContainer,
	OnLogLine,
	RegistryAuth,
	RunSpec
} from './runtime';

/** What BuildKit writes for an image, as small as it gets. */
export function imageArchive(...names: string[]) {
	const tar = pack();
	tar.entry({ name: 'manifest.json' }, JSON.stringify([{ RepoTags: names }]));
	tar.finalize();
	return buffer(tar as unknown as NodeJS.ReadableStream);
}
export const IMAGE_ARCHIVE = await imageArchive('tramline/svc_1:dep_1');

/** In-memory ContainerRuntime for tests. */
export class FakeRuntime implements ContainerRuntime {
	containers = new Map<string, ManagedContainer & { spec: RunSpec }>();
	networks = new Set<string>();
	pulled = new Set<string>();
	calls: string[] = [];
	failPull = new Map<string, string>();
	execExit = 0;
	down = false;
	followers = new Map<string, { since: number; onLine: OnLogLine; onEnd: () => void }>();
	images = new Map<string, { id: string; created: number }>();
	files = new Map<string, Buffer>();
	execs: { container: string; cmd: string[]; env?: Record<string, string> }[] = [];
	/** Decides how each exec behaves; defaults to success with no output. */
	onExec: (cmd: string[], options: ExecStreamOptions) => number | Promise<number> = () => 0;

	#guard(call: string) {
		if (this.down) throw new Error('connect ENOENT /var/run/docker.sock');
		this.calls.push(call);
	}

	async version() {
		this.#guard('version');
		return '27.0.0';
	}
	nvidia = false;
	async gpuRuntime() {
		return this.nvidia;
	}
	async ensureNetwork(name: string) {
		this.#guard(`network ${name}`);
		this.networks.add(name);
	}
	async list() {
		this.#guard('list');
		return [...this.containers.values()].map(({ spec: _, ...c }) => ({ ...c }));
	}
	async hasImage(image: string) {
		return this.pulled.has(image);
	}
	/** The credentials each pull signed in with. */
	pullAuth = new Map<string, RegistryAuth | undefined>();
	async pull(image: string, auth?: RegistryAuth) {
		this.#guard(`pull ${image}`);
		this.pullAuth.set(image, auth);
		const error = this.failPull.get(image);
		if (error) throw new Error(error);
		this.pulled.add(image);
		this.onPull?.(image);
	}
	/** Images pushed, as `repository:tag`, with the credentials they were pushed with. */
	pushed = new Map<string, { image: string; auth: RegistryAuth }>();
	/** Set to make pushes fail with this message. */
	failPush: string | null = null;
	async push(image: string, repository: string, tag: string, auth: RegistryAuth) {
		this.#guard(`push ${repository}:${tag}`);
		if (this.failPush) throw new Error(this.failPush);
		this.pushed.set(`${repository}:${tag}`, { image, auth });
		const digest = `sha256:${createHash('sha256').update(`${repository}:${tag}:${image}`).digest('hex')}`;
		this.pulled.add(`${repository}@${digest}`);
		return digest;
	}
	/** What a pull changes, e.g. a tag moving on to a newer image. */
	onPull?: (image: string) => void;
	async run(spec: RunSpec) {
		this.#guard(`run ${spec.name}`);
		this.containers.set(spec.name, {
			spec,
			name: spec.name,
			labels: spec.labels,
			networks: [spec.network],
			status: 'running',
			exitCode: null,
			restartCount: 0,
			startedAt: new Date().toISOString(),
			imageId: this.images.get(spec.image)?.id ?? `sha256:${spec.image}`,
			volumes: (spec.volumes ?? []).map((v) => v.name),
			ports: (spec.ports ?? []).map((p) => p.host)
		});
	}
	async remove(name: string) {
		this.#guard(`remove ${name}`);
		this.containers.delete(name);
	}
	stopped: string[] = [];
	async stop(name: string, timeoutSeconds: number) {
		this.#guard(`stop ${name} ${timeoutSeconds}`);
		this.stopped.push(name);
		const container = this.containers.get(name);
		if (container) container.status = 'exited';
	}
	volumes = new Map<string, Record<string, string>>();
	async ensureVolume(name: string, labels: Record<string, string>) {
		if (!this.volumes.has(name)) {
			this.#guard(`volume ${name}`);
			this.volumes.set(name, labels);
		}
	}
	async listVolumes() {
		return [...this.volumes].map(([name, labels]) => ({ name, labels }));
	}
	async removeVolume(name: string) {
		const used = [...this.containers.values()].some((c) =>
			c.spec.volumes?.some((v) => v.name === name)
		);
		if (used) return false;
		this.#guard(`rm volume ${name}`);
		this.volumes.delete(name);
		return true;
	}
	async connect(container: string, network: string) {
		this.#guard(`connect ${container} ${network}`);
		this.containers.get(container)?.networks.push(network);
	}
	async networkGateway(name: string) {
		const subnet = await this.networkSubnet(name);
		return subnet ? subnet.replace(/0\/16$/, '1') : null;
	}
	async networkSubnet(name: string) {
		if (name === 'bridge') return '172.17.0.0/16';
		const i = [...this.networks].indexOf(name);
		return i < 0 ? null : `172.${18 + i}.0.0/16`;
	}
	/** The user ID each container runs as; one that isn't here can't be told. */
	users = new Map<string, number>();
	async user(container: string) {
		return this.users.get(container) ?? null;
	}
	async addresses(container: string) {
		const c = this.containers.get(container);
		return Object.fromEntries((c?.networks ?? []).map((n, i) => [n, `172.30.${i}.2`]));
	}
	/** What an exec prints, by the command's last argument (e.g. a file `cat` reads). */
	execOutput = new Map<string, string>();
	async exec(container: string, cmd: string[]) {
		this.#guard(`exec ${container} ${cmd.at(-1)}`);
		return { exitCode: this.execExit, output: this.execOutput.get(cmd.at(-1)!) ?? '' };
	}
	async execStream(container: string, cmd: string[], options: ExecStreamOptions) {
		this.#guard(`exec ${container} ${cmd[0]}`);
		this.execs.push({ container, cmd, env: options.env });
		const code = await this.onExec(cmd, options);
		// like Docker, the output stream ends when the process does
		options.stdout?.end();
		return code;
	}
	async arch() {
		return 'aarch64';
	}
	async putFile(container: string, path: string, content: Buffer) {
		this.files.set(`${container}:${path}`, content);
	}
	archives = new Map<string, Buffer>();
	async putArchive(container: string, path: string, archive: NodeJS.ReadableStream) {
		const chunks: Buffer[] = [];
		for await (const chunk of archive) chunks.push(Buffer.from(chunk as Buffer));
		this.archives.set(`${container}:${path}`, Buffer.concat(chunks));
	}
	async loadImage(tarball: NodeJS.ReadableStream) {
		for await (const _ of tarball) {
			// drain
		}
	}
	digests = new Map<string, string>();
	async repoDigest(reference: string) {
		return this.digests.get(reference) ?? null;
	}
	async imageId(reference: string) {
		return this.images.get(reference)?.id ?? null;
	}
	async imageTags(id: string) {
		return [...this.images.entries()].filter(([, image]) => image.id === id).map(([tag]) => tag);
	}
	/** Registry digests (`repo@sha256:…`) each image goes by, by image ID. */
	imageDigests = new Map<string, string[]>();
	async listImages(repository: string) {
		const byId = new Map<
			string,
			{ id: string; tags: string[]; digests: string[]; created: number }
		>();
		for (const [tag, image] of this.images) {
			const entry = byId.get(image.id) ?? {
				id: image.id,
				tags: [],
				digests: this.imageDigests.get(image.id) ?? [],
				created: image.created
			};
			entry.tags.push(tag);
			byId.set(image.id, entry);
		}
		return [...byId.values()]
			.filter((image) => image.tags.some((tag) => tag.startsWith(`${repository}:`)))
			.sort((a, b) => b.created - a.created);
	}
	async removeImage(id: string) {
		this.calls.push(`rmi ${id}`);
		// by one of its names: that name goes
		if (this.images.has(id)) this.images.delete(id);
		for (const [tag, image] of this.images) if (image.id === id) this.images.delete(tag);
	}
	/** Containers the kernel killed something in for its memory. */
	oom = new Set<string>();
	async oomKilled(name: string) {
		return this.oom.has(name);
	}
	/** Counters tests set per container; running containers without any report nothing. */
	containerStats = new Map<string, ContainerStats>();
	async stats(name: string) {
		const container = this.containers.get(name);
		return container?.status === 'running' ? (this.containerStats.get(name) ?? null) : null;
	}
	logs(name: string, since: number, onLine: OnLogLine, onEnd: () => void) {
		this.followers.set(name, { since, onLine, onEnd });
		return () => this.followers.delete(name);
	}
}

/** An agent state directory with Railpack and Trivy already downloaded, so tests never fetch them. */
export function stateDirWithTools() {
	return mkdtempSync(path.join(tmpdir(), 'tramline-agent-'));
}

/** Stands in for verified Railpack and Trivy downloads. */
export const fakeTools = async () => Buffer.from('binary');

export function desiredContainer(overrides: Partial<DesiredContainer> = {}): DesiredContainer {
	return {
		name: 'tl-dep_1-0',
		deploymentId: 'dep_1',
		serviceId: 'svc_1',
		environmentId: 'env_1',
		replica: 0,
		image: 'traefik/whoami',
		command: null,
		env: { PORT: '80' },
		network: 'tl-env_1',
		aliases: ['whoami.production.tramline.internal', 'dep_1.tramline.internal'],
		restartPolicy: 'on_failure',
		port: 80,
		healthcheckPath: null,
		memoryMb: null,
		readOnlyRootFilesystem: false,
		volumes: [],
		tls: null,
		...overrides
	};
}

export function desiredState(
	containers: DesiredContainer[] = [desiredContainer()],
	routes: DesiredState['ingress']['routes'] = [],
	builds: DesiredState['builds'] = []
): DesiredState {
	return {
		revision: `rev-${containers.map((c) => c.name).join(',')}-${routes.length}`,
		networks: [...new Set(containers.map((c) => c.network))],
		containers,
		builds,
		scans: [],
		deletedVolumes: [],
		backups: [],
		restores: [],
		drills: [],
		queries: [],
		bucketRequests: [],
		mesh: null,
		tcpProxies: [],
		tunnel: null,
		agentUpdate: null,
		ingress: { httpPort: 8080, tls: false, routes }
	};
}
