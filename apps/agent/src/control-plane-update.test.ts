import type Docker from 'dockerode';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
	ControlPlaneUpdater,
	controlPlaneSpec,
	demuxLogs,
	swapControlPlane,
	refusedImages
} from './control-plane-update';
import { HELPER_NAME } from './self-update';

const WEB_ID = 'a'.repeat(64);
const AGENT_ID = 'c'.repeat(64);
const OLD_WEB = 'sha256:' + '1'.repeat(64);
const NEW_WEB = 'sha256:' + '2'.repeat(64);
const OLD_AGENT = 'sha256:' + '3'.repeat(64);
const NEW_AGENT = 'sha256:' + '4'.repeat(64);
const WEB_PIN = `ghcr.io/acme/tramline@sha256:${'5'.repeat(64)}`;
const AGENT_PIN = `ghcr.io/acme/tramline-agent@sha256:${'6'.repeat(64)}`;

const flush = () => new Promise((r) => setTimeout(r, 20));

/** The control plane's container as Compose made it. */
function webInfo(overrides: { project?: string } = {}) {
	return {
		Id: WEB_ID,
		Name: '/tramline-web-1',
		Image: OLD_WEB,
		Config: {
			Hostname: WEB_ID.slice(0, 12),
			Image: 'ghcr.io/acme/tramline:latest',
			User: 'node',
			Env: [
				'PATH=/usr/bin',
				'TRAMLINE_VERSION=0.1.0',
				'TRAMLINE_DATABASE_PATH=/data/tramline.db',
				'TRAMLINE_SECRET_KEY=secret'
			],
			Labels: {
				'com.docker.compose.project': overrides.project ?? 'tramline',
				'com.docker.compose.service': 'web',
				'org.opencontainers.image.version': '0.1.0'
			},
			ExposedPorts: { '3000/tcp': {} },
			Healthcheck: { Test: ['CMD', 'node', '-e', 'compose'], Interval: 30e9 }
		},
		HostConfig: {
			NetworkMode: 'tramline_default',
			Mounts: [{ Type: 'volume', Source: 'tramline_tramline-data', Target: '/data' }],
			PortBindings: { '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '3000' }] }
		},
		NetworkSettings: {
			Networks: { tramline_default: { Aliases: ['tramline-web-1', 'web', WEB_ID.slice(0, 12)] } }
		}
	};
}

const IMAGE_CONFIG = {
	Env: ['PATH=/usr/bin', 'TRAMLINE_VERSION=0.1.0'],
	Labels: { 'org.opencontainers.image.version': '0.1.0' },
	Healthcheck: { Test: ['CMD', 'node', '-e', 'image'] }
};

/**
 * Just enough of dockerode: containers by ID or name, images by reference,
 * and a log of what happened. The new control plane's health is `health`.
 */
function fakeDocker(
	options: {
		health?: 'healthy' | 'unhealthy' | 'starting';
		exits?: boolean;
		backupFails?: boolean;
		restoreFails?: boolean;
		alreadyStopped?: boolean;
		stopFails?: boolean;
		/** Removing any container but the old control plane fails. */
		removeFails?: boolean;
		leftover?: boolean;
		web?: ReturnType<typeof webInfo>;
	} = {}
) {
	const events: string[] = [];
	const web = options.web ?? webInfo();
	const containers = new Map<string, { id: string; name: string; info: unknown; running: boolean }>(
		[[WEB_ID, { id: WEB_ID, name: 'tramline-web-1', info: web, running: true }]]
	);
	if (options.leftover) {
		containers.set('stale', {
			id: 'stale',
			name: 'tramline-web-1-previous',
			info: {},
			running: false
		});
	}
	const images = new Map<string, string>([
		[OLD_WEB, OLD_WEB],
		[WEB_PIN, NEW_WEB],
		[AGENT_PIN, NEW_AGENT],
		[OLD_AGENT, OLD_AGENT]
	]);
	const find = (ref: string) =>
		containers.get(ref) ?? [...containers.values()].find((c) => c.name === ref);
	let created = 0;
	const handle = (ref: string) => ({
		inspect: async () => {
			const c = find(ref);
			if (!c) throw Object.assign(new Error('no such container'), { statusCode: 404 });
			if (c.id === WEB_ID) return { ...web, Name: `/${c.name}` };
			return {
				Id: c.id,
				Name: `/${c.name}`,
				RestartCount: 0,
				State: {
					Running: !options.exits,
					ExitCode: options.exits ? 1 : 0,
					Health: { Status: options.health ?? 'healthy' }
				}
			};
		},
		rename: async ({ name }: { name: string }) => {
			events.push(`rename ${find(ref)!.name} -> ${name}`);
			find(ref)!.name = name;
		},
		stop: async () => {
			if (options.alreadyStopped)
				throw Object.assign(new Error('not modified'), { statusCode: 304 });
			if (options.stopFails) throw Object.assign(new Error('Docker is busy'), { statusCode: 500 });
			events.push(`stop ${find(ref)!.name}`);
			find(ref)!.running = false;
		},
		start: async () => {
			events.push(`start ${find(ref)!.name}`);
			find(ref)!.running = true;
		},
		remove: async () => {
			const c = find(ref);
			if (!c) return;
			if (options.removeFails && c.id !== WEB_ID) throw new Error('device busy');
			events.push(`remove ${c.name}`);
			containers.delete(c.id);
		},
		wait: async () => {
			const c = find(ref)!;
			const spec = c.info as { Cmd: string[] };
			const fails =
				(options.backupFails && spec.Cmd[1] === 'backup') ||
				(options.restoreFails && spec.Cmd[1] === 'restore');
			return { StatusCode: fails ? 1 : 0 };
		},
		logs: async () => {
			const text = Buffer.from('Error: migration 0047 failed\n');
			const header = Buffer.from([1, 0, 0, 0, 0, 0, 0, text.length]);
			return Buffer.concat([header, text]);
		}
	});
	const docker = {
		getContainer: handle,
		getImage: (ref: string) => ({
			inspect: async () => {
				if (!images.has(ref)) throw Object.assign(new Error('no such image'), { statusCode: 404 });
				return { Id: images.get(ref), Config: IMAGE_CONFIG };
			},
			tag: async ({ repo, tag }: { repo: string; tag: string }) => {
				events.push(`tag ${ref.slice(0, ref.indexOf('@'))} as ${repo}:${tag}`);
				images.set(`${repo}:${tag}`, images.get(ref)!);
			}
		}),
		createContainer: async (spec: Docker.ContainerCreateOptions & { Cmd?: string[] }) => {
			const id = `new${++created}`;
			const name = spec.name ?? `job${created}`;
			if (spec.Cmd?.[0] === 'data') events.push(`data ${spec.Cmd[1]} ${spec.Cmd[3]}`);
			else events.push(`create ${name} on ${spec.Image}`);
			containers.set(id, { id, name, info: spec, running: false });
			return handle(id);
		}
	} as unknown as Docker;
	return { docker, events, containers, images };
}

describe('controlPlaneSpec', () => {
	it("keeps Compose's name, aliases, ports and health check, and leaves the image's own settings", () => {
		const spec = controlPlaneSpec(webInfo() as never, IMAGE_CONFIG, 'ghcr.io/acme/tramline:latest');
		expect(spec).toMatchObject({
			name: 'tramline-web-1',
			Image: 'ghcr.io/acme/tramline:latest',
			Env: ['TRAMLINE_DATABASE_PATH=/data/tramline.db', 'TRAMLINE_SECRET_KEY=secret'],
			Labels: { 'com.docker.compose.project': 'tramline', 'com.docker.compose.service': 'web' },
			ExposedPorts: { '3000/tcp': {} },
			Healthcheck: { Test: ['CMD', 'node', '-e', 'compose'] },
			NetworkingConfig: {
				EndpointsConfig: { tramline_default: { Aliases: ['tramline-web-1', 'web'] } }
			}
		});
		expect(spec.Labels).not.toHaveProperty(['org.opencontainers.image.version']);
		// a health check the same as the image's is the new image's to set
		const same = webInfo();
		same.Config.Healthcheck = IMAGE_CONFIG.Healthcheck as never;
		expect(controlPlaneSpec(same as never, IMAGE_CONFIG, 'x')).not.toHaveProperty('Healthcheck');
	});
});

describe('swapControlPlane', () => {
	const now = () => new Date('2026-12-08T10:00:00Z');
	const COPY = '/data/backups/before-0.2.0-2026-12-08T10-00-00-000Z';

	it('copies the database aside while the old one is stopped, then starts the new one', async () => {
		const { docker, events, containers } = fakeDocker();
		const copy = await swapControlPlane(docker, webInfo() as never, 'img', '0.2.0', {
			pollMs: 1,
			log: () => {},
			now
		});
		expect(copy).toBe(COPY);
		expect(events).toEqual([
			'rename tramline-web-1 -> tramline-web-1-previous',
			'stop tramline-web-1-previous',
			`data backup ${COPY}`,
			'start job1',
			'remove job1',
			'create tramline-web-1 on img',
			'start tramline-web-1',
			'remove tramline-web-1-previous'
		]);
		expect([...containers.values()].map((c) => c.name)).toEqual(['tramline-web-1']);
	});

	it('goes back to the old one, and its database, when the new one is unhealthy', async () => {
		const { docker, events } = fakeDocker({ health: 'unhealthy' });
		const swap = swapControlPlane(docker, webInfo() as never, 'img', '0.2.0', {
			pollMs: 1,
			log: () => {},
			now
		});
		await expect(swap).rejects.toThrow(
			/Tramline 0\.2\.0 is unhealthy\nError: migration 0047 failed/
		);
		await expect(swap).rejects.toThrow(
			/previous version is running again, with its database as it was before the update/
		);
		expect(events.slice(-6)).toEqual([
			'remove tramline-web-1',
			`data restore ${COPY}`,
			'start job3',
			'remove job3',
			'rename tramline-web-1-previous -> tramline-web-1',
			'start tramline-web-1'
		]);
	});

	it('gives up after a while when the new one never becomes healthy, or stops', async () => {
		const slow = fakeDocker({ health: 'starting' });
		await expect(
			swapControlPlane(slow.docker, webInfo() as never, 'img', '0.2.0', {
				pollMs: 1,
				healthyMs: 30,
				log: () => {}
			})
		).rejects.toThrow(/wasn't healthy within 0 minutes/);

		const crashing = fakeDocker({ exits: true });
		await expect(
			swapControlPlane(crashing.docker, webInfo() as never, 'img', '0.2.0', {
				pollMs: 1,
				log: () => {}
			})
		).rejects.toThrow(/stopped \(exit code 1\)/);
		expect(crashing.events.at(-1)).toBe('start tramline-web-1');
	});

	it("doesn't start the new one when the database can't be copied", async () => {
		const { docker, events } = fakeDocker({ backupFails: true });
		await expect(
			swapControlPlane(docker, webInfo() as never, 'img', '0.2.0', { pollMs: 1, log: () => {} })
		).rejects.toThrow(/Copying the database aside failed[\s\S]*running again\.$/);
		expect(events.some((e) => e.startsWith('create tramline-web-1'))).toBe(false);
		expect(events.some((e) => e.startsWith('data restore'))).toBe(false);
		expect(events.at(-1)).toBe('start tramline-web-1');
	});
});

describe('demuxLogs', () => {
	it("reads Docker's framed log stream, and plain text as it is", () => {
		const frame = (stream: number, text: string) => {
			const body = Buffer.from(text);
			const header = Buffer.alloc(8);
			header[0] = stream;
			header.writeUInt32BE(body.length, 4);
			return Buffer.concat([header, body]);
		};
		expect(demuxLogs(Buffer.concat([frame(1, 'listening\n'), frame(2, 'boom\n')]))).toBe(
			'listening\nboom\n'
		);
		expect(demuxLogs(Buffer.from('a TTY says this\n'))).toBe('a TTY says this\n');
	});
});

describe('swapControlPlane, when things are already half done or go wrong twice', () => {
	it('clears a container left by an earlier swap, and copes with the old one already stopped', async () => {
		const { docker, events } = fakeDocker({ leftover: true, alreadyStopped: true });
		await swapControlPlane(docker, webInfo() as never, 'img', '0.2.0', {
			pollMs: 1,
			log: () => {}
		});
		expect(events[0]).toBe('remove tramline-web-1-previous');
		expect(events).not.toContain('stop tramline-web-1-previous');
		expect(events.at(-1)).toBe('remove tramline-web-1-previous');
	});

	it("says where the copy is when it can't be put back", async () => {
		const { docker, events } = fakeDocker({ health: 'unhealthy', restoreFails: true });
		await expect(
			swapControlPlane(docker, webInfo() as never, 'img', '0.2.0', { pollMs: 1, log: () => {} })
		).rejects.toThrow(
			/previous version is running again\. Putting the database back failed \(exit code 1\); the copy is in \/data\/backups\/before-0\.2\.0-/
		);
		expect(events.at(-1)).toBe('start tramline-web-1');
	});

	it("puts the old one's name back when it can't be stopped", async () => {
		const { docker, events } = fakeDocker({ stopFails: true });
		await expect(
			swapControlPlane(docker, webInfo() as never, 'img', '0.2.0', { pollMs: 1, log: () => {} })
		).rejects.toThrow('Docker is busy');
		expect(events).toEqual([
			'rename tramline-web-1 -> tramline-web-1-previous',
			'rename tramline-web-1-previous -> tramline-web-1'
		]);
	});

	it("carries on when the containers it's done with won't go", async () => {
		const ok = fakeDocker({ removeFails: true });
		await swapControlPlane(ok.docker, webInfo() as never, 'img', '0.2.0', {
			pollMs: 1,
			log: () => {}
		});
		expect(ok.events.at(-1)).toBe('remove tramline-web-1-previous');

		const back = fakeDocker({ removeFails: true, health: 'unhealthy' });
		await expect(
			swapControlPlane(back.docker, webInfo() as never, 'img', '0.2.0', {
				pollMs: 1,
				log: () => {}
			})
		).rejects.toThrow(/with its database as it was/);
		expect(back.events.at(-1)).toBe('start tramline-web-1');
	});

	it('logs what it does by default', async () => {
		const logged: string[] = [];
		const log = console.log;
		console.log = (m: string) => void logged.push(m);
		try {
			await swapControlPlane(fakeDocker().docker, webInfo() as never, 'img', '0.2.0', {
				pollMs: 1
			});
		} finally {
			console.log = log;
		}
		expect(logged).toContain('[agent] control plane on 0.2.0');
	});
});

describe('ControlPlaneUpdater', () => {
	let stateDir: string;
	let runtime: {
		calls: string[];
		pull: (ref: string) => Promise<void>;
		run: (spec: { name: string; cmd: string[] }) => Promise<void>;
		remove: (name: string) => Promise<void>;
	};

	beforeEach(() => {
		stateDir = mkdtempSync(path.join(tmpdir(), 'cpu-'));
		const calls: string[] = [];
		runtime = {
			calls,
			pull: async (ref) => void calls.push(`pull ${ref}`),
			run: async (spec) => void calls.push(`run ${spec.name} ${spec.cmd.join(' ')}`),
			remove: async (name) => void calls.push(`remove ${name}`)
		};
	});

	const self = (id = OLD_AGENT) => ({
		containerId: AGENT_ID,
		reference: 'ghcr.io/acme/tramline-agent:latest',
		id,
		socketBind: '/var/run/docker.sock:/var/run/docker.sock',
		compose: 'tramline'
	});
	const update = {
		id: 'cpu_1',
		version: '0.2.0',
		container: WEB_ID,
		web: WEB_PIN,
		agent: AGENT_PIN
	};

	it('updates the control plane, then hands over to the new agent, which reports it done', async () => {
		const fake = fakeDocker();
		const updater = new ControlPlaneUpdater(runtime as never, fake.docker, {
			stateDir,
			self: self(),
			log: () => {},
			healthyMs: 1_000
		});
		updater.want(update);
		expect(updater.report).toMatchObject({ state: 'running', detail: 'Pulling Tramline 0.2.0' });
		await new Promise((r) => setTimeout(r, 2_500));
		expect(runtime.calls).toEqual([
			`pull ${WEB_PIN}`,
			`pull ${AGENT_PIN}`,
			`remove ${HELPER_NAME}`,
			`run ${HELPER_NAME} update ${AGENT_ID} ${NEW_AGENT}`
		]);
		// both named by version, and as `latest`, which is what Compose runs
		expect(fake.events.filter((e) => e.startsWith('tag'))).toEqual([
			'tag ghcr.io/acme/tramline as ghcr.io/acme/tramline:0.2.0',
			'tag ghcr.io/acme/tramline as ghcr.io/acme/tramline:latest',
			'tag ghcr.io/acme/tramline-agent as ghcr.io/acme/tramline-agent:0.2.0',
			'tag ghcr.io/acme/tramline-agent as ghcr.io/acme/tramline-agent:latest'
		]);
		expect(fake.events).toContain('create tramline-web-1 on ghcr.io/acme/tramline:latest');
		expect(updater.report).toMatchObject({
			state: 'running',
			detail: 'Restarting the agent on 0.2.0'
		});
		// asking again changes nothing
		updater.want(update);
		expect(runtime.calls).toHaveLength(4);

		// the new agent starts on the new image and settles
		const next = new ControlPlaneUpdater(runtime as never, fake.docker, {
			stateDir,
			self: self(NEW_AGENT),
			log: () => {},
			settleMs: 1
		});
		await flush();
		expect(next.report).toMatchObject({
			id: 'cpu_1',
			state: 'succeeded',
			detail: 'Updated to 0.2.0'
		});

		// an agent that came back on the old image says the agent didn't stay up
		writeFileSync(
			path.join(stateDir, 'control-plane-update.json'),
			JSON.stringify({
				...JSON.parse(readFileSync(path.join(stateDir, 'control-plane-update.json'), 'utf8')),
				state: 'restarting'
			})
		);
		const back = new ControlPlaneUpdater(runtime as never, fake.docker, {
			stateDir,
			self: self(OLD_AGENT),
			log: () => {}
		});
		expect(back.report).toMatchObject({
			state: 'failed',
			error: expect.stringMatching(/control plane is on 0\.2\.0, but its agent didn't stay up/)
		});
	}, 10_000);

	it('leaves a container from another Compose project alone', async () => {
		const fake = fakeDocker({ web: webInfo({ project: 'someone-else' }) });
		const updater = new ControlPlaneUpdater(runtime as never, fake.docker, {
			stateDir,
			self: self(),
			log: () => {}
		});
		updater.want(update);
		await flush();
		expect(updater.report).toMatchObject({
			state: 'failed',
			error: expect.stringMatching(/isn't in this agent's Docker Compose project \(tramline\)/)
		});
		expect(runtime.calls).toEqual([]);
		expect(fake.events).toEqual([]);
	});

	it("skips what's already on the release, and fails clearly when the control plane is gone", async () => {
		const fake = fakeDocker();
		fake.images.set(WEB_PIN, OLD_WEB);
		fake.images.set(AGENT_PIN, OLD_AGENT);
		const updater = new ControlPlaneUpdater(runtime as never, fake.docker, {
			stateDir,
			self: self(),
			log: () => {}
		});
		updater.want(update);
		await flush();
		expect(updater.report).toMatchObject({ state: 'succeeded', detail: 'Updated to 0.2.0' });
		expect(fake.events.some((e) => e.startsWith('stop') || e.startsWith('create'))).toBe(false);

		updater.want({ ...update, id: 'cpu_2', container: 'b'.repeat(64) });
		await flush();
		expect(updater.report).toMatchObject({
			id: 'cpu_2',
			state: 'failed',
			error: expect.stringMatching(/container \(bbbbbbbbbbbb\) isn't on this machine/)
		});
	});

	it("fails without touching the control plane when a pull doesn't work", async () => {
		const fake = fakeDocker();
		runtime.pull = async () => {
			throw new Error('manifest unknown');
		};
		const updater = new ControlPlaneUpdater(runtime as never, fake.docker, {
			stateDir,
			self: self(),
			log: () => {}
		});
		updater.want(update);
		await flush();
		expect(updater.report).toMatchObject({ state: 'failed', error: 'manifest unknown' });
		expect(fake.events.some((e) => e.startsWith('stop'))).toBe(false);
	});

	it('gives up on a pull that never finishes, and logs to the console by default', async () => {
		const logged: string[] = [];
		const log = console.log;
		console.log = (m: string) => void logged.push(m);
		try {
			runtime.pull = () => new Promise(() => {});
			const updater = new ControlPlaneUpdater(runtime as never, fakeDocker().docker, {
				stateDir,
				self: self(),
				pullDeadlineMs: 5
			});
			updater.want(update);
			await flush();
			expect(updater.report).toMatchObject({
				state: 'failed',
				error: `Pulling ${WEB_PIN} took over 0 minutes`
			});
		} finally {
			console.log = log;
		}
		expect(logged).toContain('[agent] control plane update cpu_1: pulling 0.2.0');
	});

	it('calls an update the agent restarted in the middle of a failure', () => {
		writeFileSync(
			path.join(stateDir, 'control-plane-update.json'),
			JSON.stringify({ id: 'cpu_1', version: '0.2.0', state: 'running' })
		);
		const updater = new ControlPlaneUpdater(runtime as never, fakeDocker().docker, {
			stateDir,
			self: self(),
			log: () => {}
		});
		expect(updater.report).toMatchObject({
			state: 'failed',
			error: expect.stringMatching(/restarted/)
		});
	});
});

describe('which images an update may bring', () => {
	const pin = (repository: string) => `${repository}@sha256:${'a'.repeat(64)}`;
	const official = {
		web: pin('ghcr.io/jtcorrin/tramline-web'),
		agent: pin('ghcr.io/jtcorrin/tramline-agent')
	};

	it("takes the agent's own repository, and the control plane's from the same owner", () => {
		expect(refusedImages('ghcr.io/jtcorrin/tramline-agent:0.1.12', official)).toBeNull();
		expect(refusedImages(pin('ghcr.io/jtcorrin/tramline-agent'), official)).toBeNull();
		expect(
			refusedImages('registry.example.com:5000/me/tramline-agent', {
				web: pin('registry.example.com:5000/me/tramline-web'),
				agent: pin('registry.example.com:5000/me/tramline-agent')
			})
		).toBeNull();
		expect(refusedImages('ghcr.io/fork/tramline-agent:latest', official)).toContain(
			'docker-compose.yml'
		);
		const evil = { ...official, agent: pin('ghcr.io/evil/tramline-agent') };
		expect(refusedImages('ghcr.io/jtcorrin/tramline-agent:latest', evil)).toContain(
			'ghcr.io/evil/tramline-agent'
		);
		expect(
			refusedImages('ghcr.io/jtcorrin/tramline-agent:latest', {
				...official,
				web: pin('ghcr.io/jtcorrin-evil/tramline-web')
			})
		).toContain("isn't from ghcr.io/jtcorrin");
	});

	it("only takes Tramline's own when the agent was built here", () => {
		for (const own of ['tramline-agent', 'tramline-agent:dev', `sha256:${'b'.repeat(64)}`]) {
			expect(refusedImages(own, official), own).toBeNull();
			expect(refusedImages(own, { ...official, agent: pin('ghcr.io/evil/x') }), own).toBeTruthy();
		}
	});
});
