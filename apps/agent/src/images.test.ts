import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ImageJanitor, SWEEP_EVERY_MS, UNUSED_GRACE_MS } from './images';
import { LABELS, type ManagedContainer } from './runtime';
import { desiredState } from './testing';

const HOUR = 3600_000;

/** Images by ID, with their tags; removing one a container uses is refused, as Docker does. */
function fakeImages(images: Record<string, string[]>, usedElsewhere: string[] = []) {
	const removed: string[] = [];
	return {
		removed,
		imageId: async (ref: string) =>
			ref in images
				? ref
				: (Object.entries(images).find(([, tags]) => tags.includes(ref))?.[0] ?? null),
		imageTags: async (id: string) => images[id] ?? [],
		removeImage: async (id: string) => {
			if (usedElsewhere.includes(id)) return;
			delete images[id];
			removed.push(id);
		}
	};
}

const container = (
	imageId: string,
	role = 'workload',
	name = `tl-${imageId}`
): ManagedContainer => ({
	name,
	labels: { [LABELS.role]: role },
	networks: [],
	status: 'running',
	exitCode: null,
	restartCount: 0,
	startedAt: null,
	imageId
});

function setup(images: Record<string, string[]>, usedElsewhere: string[] = []) {
	const runtime = fakeImages(images, usedElsewhere);
	let now = 1_000_000_000;
	const stateDir = mkdtempSync(path.join(tmpdir(), 'images-'));
	const logs: string[] = [];
	const janitor = new ImageJanitor(runtime, {
		stateDir,
		log: (m) => logs.push(m),
		now: () => now
	});
	return {
		runtime,
		janitor,
		logs,
		stateDir,
		later: (ms: number) => (now += ms)
	};
}

const roomy = { usedMb: 5_000, totalMb: 20_000 };
const full = { usedMb: 18_000, totalMb: 20_000 };

describe('ImageJanitor', () => {
	it('removes an image a workload ran once nothing has used it for a day', async () => {
		const { runtime, janitor, later, logs } = setup({
			'sha256:old': ['supabase/studio:v1'],
			'sha256:new': ['supabase/studio:v2']
		});
		janitor.observe([container('sha256:old')]);
		// v2 replaces v1
		later(HOUR);
		janitor.observe([container('sha256:new')]);
		await janitor.sweep(desiredState([]), [container('sha256:new')], roomy);
		expect(runtime.removed).toEqual([]);

		later(UNUSED_GRACE_MS);
		await janitor.sweep(desiredState([]), [container('sha256:new')], roomy);
		expect(runtime.removed).toEqual(['sha256:old']);
		expect(logs).toContain('removed 1 unused image(s): supabase/studio:v1');
	});

	it('never touches images it never saw a workload run, nor ones in use or wanted', async () => {
		const { runtime, janitor, later } = setup({
			'sha256:theirs': ['postgres:16'],
			'sha256:ingress': ['caddy:2-alpine'],
			'sha256:wanted': ['traefik/whoami:v1'],
			'sha256:running': ['redis:7']
		});
		janitor.observe([
			container('sha256:ingress', 'ingress'),
			container('sha256:wanted'),
			container('sha256:running')
		]);
		later(UNUSED_GRACE_MS + HOUR);
		// the whoami container is gone, but the control plane still wants it run here
		const desired = desiredState([]);
		desired.containers = [{ image: 'traefik/whoami:v1' } as (typeof desired.containers)[number]];
		await janitor.sweep(desired, [container('sha256:running')], full);
		expect(runtime.removed).toEqual([]);
	});

	it('leaves built images to the builder, which keeps them for rollbacks', async () => {
		const { runtime, janitor, later } = setup({ 'sha256:built': ['tramline/svc_1:dep_1'] });
		janitor.observe([container('sha256:built')]);
		later(UNUSED_GRACE_MS + HOUR);
		await janitor.sweep(desiredState([]), [], roomy);
		expect(runtime.removed).toEqual([]);
	});

	it('removes unused images at once when the disk is under pressure, and sweeps each time', async () => {
		const { runtime, janitor } = setup({ 'sha256:a': ['a:1'], 'sha256:b': ['b:1'] });
		janitor.observe([container('sha256:a')]);
		await janitor.sweep(desiredState([]), [container('sha256:a')], full);
		expect(runtime.removed).toEqual([]);
		janitor.observe([container('sha256:b')]);
		// a moment later: no waiting for the hour, nor the day
		await janitor.sweep(desiredState([]), [container('sha256:b')], full);
		expect(runtime.removed).toEqual(['sha256:a']);
	});

	it('sweeps at most hourly otherwise', async () => {
		const { runtime, janitor, later } = setup({ 'sha256:a': ['a:1'] });
		janitor.observe([container('sha256:a')]);
		// a sweep just short of the day: nothing to remove yet
		later(UNUSED_GRACE_MS - 30 * 60_000);
		await janitor.sweep(desiredState([]), [], roomy);
		// the day has passed, but the last sweep was only half an hour ago
		later(31 * 60_000);
		await janitor.sweep(desiredState([]), [], roomy);
		expect(runtime.removed).toEqual([]);
		// an hour after it
		later(30 * 60_000);
		await janitor.sweep(desiredState([]), [], roomy);
		expect(runtime.removed).toEqual(['sha256:a']);
		expect(SWEEP_EVERY_MS).toBe(HOUR);
	});

	it('keeps trying an image another container still uses, and remembers across restarts', async () => {
		const images = { 'sha256:shared': ['nginx:1'] };
		const { runtime, janitor, later, stateDir } = setup(images, ['sha256:shared']);
		janitor.observe([container('sha256:shared')]);
		later(UNUSED_GRACE_MS + HOUR);
		await janitor.sweep(desiredState([]), [], roomy);
		expect(runtime.removed).toEqual([]);
		const ledger = JSON.parse(readFileSync(path.join(stateDir, 'images.json'), 'utf8'));
		expect(Object.keys(ledger)).toEqual(['sha256:shared']);
		// a restarted agent picks up where it left off
		const again = new ImageJanitor(runtime, {
			stateDir,
			now: () => Date.now() + UNUSED_GRACE_MS * 10
		});
		await again.sweep(desiredState([]), [], roomy);
		expect(runtime.removed).toEqual([]);
	});

	it('reports a removal that fails, and carries on', async () => {
		const { runtime, janitor, later, logs } = setup({ 'sha256:a': ['a:1'], 'sha256:b': ['b:1'] });
		const remove = runtime.removeImage;
		runtime.removeImage = async (id: string) => {
			if (id === 'sha256:a') throw new Error('Docker is busy');
			return remove(id);
		};
		janitor.observe([container('sha256:a'), container('sha256:b', 'workload', 'tl-b')]);
		later(UNUSED_GRACE_MS + HOUR);
		await janitor.sweep(desiredState([]), [], roomy);
		expect(runtime.removed).toEqual(['sha256:b']);
		expect(
			logs.some((l) => l.startsWith('removing unused image') && l.includes('Docker is busy'))
		).toBe(true);
	});
});
