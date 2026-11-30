import { mkdirSync, renameSync, writeFileSync, type WriteFileOptions } from 'node:fs';
import path from 'node:path';

/** Atomically writes a file by writing to a sibling temporary path and renaming it into place. */
export function writeFileAtomic(
	filePath: string,
	content: string | NodeJS.ArrayBufferView,
	options?: WriteFileOptions
) {
	mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, content, options);
	renameSync(tmp, filePath);
}

/** Human-readable message for an unknown thrown error. */
export const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);
