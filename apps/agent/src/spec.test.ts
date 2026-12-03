import { describe, expect, it } from 'vitest';
import { LABELS } from './runtime';
import { toRunSpec } from './spec';
import { desiredContainer } from './testing';

describe('the container command', () => {
	it("passes an image's arguments to its entrypoint as they are", () => {
		const spec = toRunSpec(
			desiredContainer({ args: ['start', '--main-service', '/home/deno/main'] }),
			'node_1'
		);
		expect(spec.cmd).toEqual(['start', '--main-service', '/home/deno/main']);
	});

	it('runs a start command in a shell, and leaves the image alone without one', () => {
		expect(toRunSpec(desiredContainer({ command: 'node a.js && x' }), 'node_1').cmd).toEqual([
			'/bin/sh',
			'-c',
			'node a.js && x'
		]);
		expect(toRunSpec(desiredContainer({ command: null }), 'node_1').cmd).toBeUndefined();
	});

	it('keeps the spec hash of a container without arguments', () => {
		expect(toRunSpec(desiredContainer(), 'node_1').labels[LABELS.spec]).toBe(
			toRunSpec(desiredContainer({ args: undefined }), 'node_1').labels[LABELS.spec]
		);
	});
});
