import { PassThrough, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extract, pack } from 'tar-stream';

/** The files of an image archive that say what its images are called. */
const INDEX = 'index.json';
const MANIFEST = 'manifest.json';
/** Everything else BuildKit writes: content, named by its hash, and the layout's version. */
const CONTENT = /^(oci-layout|blobs\/sha256\/[0-9a-f]{64})$/;
const DIRECTORY = /^blobs(\/sha256)?\/?$/;
const MAX_INDEX_BYTES = 1024 * 1024;

export class RefusedImage extends Error {}
const refuse = (why: string) => new RefusedImage(`The build's image was refused: ${why}`);

/** `docker.io/tramline/x:1` and `tramline/x:1` are the same image. */
const familiar = (name: string) => name.replace(/^docker\.io\//, '');

function checkName(name: unknown, image: string) {
	if (typeof name !== 'string' || familiar(name) !== familiar(image)) {
		throw refuse(`it's named ${JSON.stringify(name)?.slice(0, 200)}, not ${image}`);
	}
}

/** Throws unless every name an index gives is `image`'s. */
export function checkIndex(file: string, content: string, image: string) {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		throw refuse(`its ${file} isn't JSON`);
	}
	if (file === MANIFEST) {
		if (!Array.isArray(parsed)) throw refuse(`its ${file} isn't a list`);
		for (const entry of parsed as { RepoTags?: unknown }[]) {
			const tags = entry?.RepoTags ?? [];
			if (!Array.isArray(tags)) throw refuse(`its ${file} has no list of names`);
			for (const tag of tags) checkName(tag, image);
		}
		return;
	}
	const manifests = (parsed as { manifests?: unknown } | null)?.manifests;
	if (!Array.isArray(manifests)) throw refuse(`its ${file} has no manifests`);
	for (const entry of manifests as { annotations?: Record<string, unknown> }[]) {
		const annotations = entry?.annotations ?? {};
		const name = annotations['io.containerd.image.name'];
		if (name !== undefined) checkName(name, image);
		// the tag alone, as BuildKit writes it
		const ref = annotations['org.opencontainers.image.ref.name'];
		if (ref !== undefined && ref !== image.split(':').at(-1)) checkName(ref, image);
	}
}

/**
 * Copies a build's image archive, letting through only an archive of `image`.
 *
 * `docker load` gives images whatever names their archive says, so an archive
 * that a build managed to replace could otherwise take over the name of
 * another tenant's image, or of one the node itself runs. The archive is
 * written out again entry by entry rather than passed on, so Docker can't
 * read it differently from how it was checked. A refused archive never ends.
 */
export async function copyImageArchive(
	input: NodeJS.ReadableStream,
	output: NodeJS.WritableStream,
	image: string
) {
	const entries = extract();
	const checked = pack();
	const seen = new Set<string>();

	const copy = async () => {
		for await (const entry of entries) {
			const { type, size } = entry.header;
			const name = entry.header.name.replace(/^\.\//, '');
			if (type === 'directory' && DIRECTORY.test(name)) {
				checked.entry({ name, type, mode: 0o755 });
				entry.resume();
				continue;
			}
			// a link could stand in for an index that was never checked
			if (type !== 'file') throw refuse(`it has a ${type} in it`);
			if (seen.has(name)) throw refuse(`it has ${name.slice(0, 200)} twice`);
			seen.add(name);
			if (name === INDEX || name === MANIFEST) {
				if ((size ?? 0) > MAX_INDEX_BYTES) throw refuse(`its ${name} is too large`);
				const chunks: Buffer[] = [];
				for await (const chunk of entry) chunks.push(chunk as Buffer);
				const content = Buffer.concat(chunks);
				checkIndex(name, content.toString('utf8'), image);
				checked.entry({ name, mode: 0o644 }, content);
			} else if (CONTENT.test(name)) {
				await pipeline(entry, checked.entry({ name, size, mode: 0o644 }) as unknown as Writable);
			} else throw refuse(`it has an unexpected file, ${name.slice(0, 200)}`);
		}
		if (!seen.has(INDEX) && !seen.has(MANIFEST)) throw refuse('it has no index');
		checked.finalize();
	};

	const source = new PassThrough();
	input.pipe(source);
	const reading = pipeline(source, entries as unknown as Writable);
	const writing = pipeline(checked as unknown as NodeJS.ReadableStream, output);
	const copying = copy();
	try {
		await Promise.all([reading, copying, writing]);
	} catch (error) {
		// the refusal says more than the streams it cut off
		const why = await copying.then(
			() => error,
			(e: unknown) => e
		);
		entries.destroy();
		checked.destroy(why as Error);
		await Promise.allSettled([reading, writing]);
		// whatever is writing the archive can finish
		input.unpipe(source);
		input.resume();
		throw why;
	}
}
