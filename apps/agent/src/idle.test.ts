import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { idleForever } from './idle';

describe('idleForever', () => {
	it('never settles', async () => {
		const settled = await Promise.race([idleForever().then(() => true), sleep(20, false)]);
		expect(settled).toBe(false);
	});

	it('keeps a process with nothing else to do alive', async () => {
		const url = pathToFileURL(new URL('./idle.ts', import.meta.url).pathname).href;
		const child = spawn(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`const { idleForever } = await import(${JSON.stringify(url)}); await idleForever();`
			],
			{ stdio: 'ignore' }
		);
		try {
			const exited = await Promise.race([
				new Promise<number | null>((resolve) => child.once('exit', resolve)),
				sleep(1_500, 'running' as const)
			]);
			expect(exited).toBe('running');
		} finally {
			child.kill();
		}
	});
});
