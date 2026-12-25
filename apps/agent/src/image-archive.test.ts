import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pack, extract } from 'tar-stream';
import { describe, expect, it } from 'vitest';
import { copyImageArchive } from './builder/image-archive';

const IMAGE = 'tramline/svc_1:dep_1';
const LAYER = Buffer.alloc(3_000_000, 'layer');
const BLOB = `blobs/sha256/${createHash('sha256').update(LAYER).digest('hex')}`;

const index = (name = `docker.io/${IMAGE}`, ref = 'dep_1') =>
	JSON.stringify({
		schemaVersion: 2,
		manifests: [
			{
				annotations: {
					'io.containerd.image.name': name,
					'org.opencontainers.image.ref.name': ref
				}
			}
		]
	});
const manifest = (...tags: string[]) => JSON.stringify([{ Config: BLOB, RepoTags: tags }]);

type Entry = [name: string, content: string | Buffer] | { name: string; linkname: string };
const good: Entry[] = [
	[BLOB, LAYER],
	['index.json', index()],
	['manifest.json', manifest(IMAGE)],
	['oci-layout', '{"imageLayoutVersion":"1.0.0"}']
];

function archive(entries: Entry[]) {
	const tar = pack();
	tar.entry({ name: 'blobs/sha256/', type: 'directory' });
	for (const e of entries) {
		if (Array.isArray(e)) tar.entry({ name: e[0] }, e[1]);
		else tar.entry({ name: e.name, type: 'symlink', linkname: e.linkname });
	}
	tar.finalize();
	return tar as unknown as NodeJS.ReadableStream;
}

async function copy(entries: Entry[]) {
	const input = new PassThrough();
	archive(entries).pipe(input);
	const output = new PassThrough();
	const received = buffer(output).catch(() => null);
	await copyImageArchive(input, output, IMAGE);
	return (await received)!;
}

describe('copying a built image archive', () => {
	it("passes on the build's own image, whole", async () => {
		const files = new Map<string, Buffer>();
		const read = extract();
		read.end(await copy(good));
		for await (const entry of read) {
			const chunks: Buffer[] = [];
			for await (const chunk of entry) chunks.push(chunk as Buffer);
			files.set(entry.header.name, Buffer.concat(chunks));
		}
		expect(files.get(BLOB)!.equals(LAYER)).toBe(true);
		expect(files.get('index.json')!.toString()).toBe(index());
		expect([...files.keys()]).toEqual(expect.arrayContaining(['manifest.json', 'oci-layout']));
	});

	it.each<[string, Entry[], string]>([
		[
			"another image's name beside its own",
			[['manifest.json', manifest(IMAGE, 'caddy:2-alpine')]],
			'"caddy:2-alpine"'
		],
		['another name in the index', [['index.json', index('docker.io/library/caddy:2')]], 'caddy:2'],
		['another ref name', [['index.json', index(undefined, 'caddy:2')]], 'caddy:2'],
		["another service's image", [['manifest.json', manifest('tramline/svc_2:dep_1')]], 'svc_2'],
		['the old names file', [...good, ['repositories', '{}']], 'unexpected file'],
		['a link', [{ name: 'manifest.json', linkname: BLOB }], 'a symlink'],
		['a second index', [...good, ['./index.json', index()]], 'twice'],
		['a path out of the archive', [['../manifest.json', '[]']], 'unexpected file'],
		['no index', [[BLOB, LAYER]], 'no index'],
		['an index that is not JSON', [['index.json', '{']], "isn't JSON"]
	])('refuses %s', async (_, entries, error) => {
		await expect(copy(entries)).rejects.toThrow(error);
	});

	it('lets the build finish writing after refusing, and never ends the output', async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		let ended = false;
		output.on('end', () => (ended = true)).on('error', () => {});
		output.resume();
		const written = new Promise((resolve) => input.on('end', resolve));
		archive([['manifest.json', manifest('caddy:2-alpine')], ...good.slice(0, 1)]).pipe(input);
		await expect(copyImageArchive(input, output, IMAGE)).rejects.toThrow('refused');
		await written;
		expect(ended).toBe(false);
		expect(output.destroyed).toBe(true);
	});
});
