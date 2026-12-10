import { describe, expect, it } from 'vitest';
import type { ManagedContainer } from './runtime';
import {
	BucketKeeper,
	parseBucketInfo,
	parseKeyList,
	parseSize,
	RECHECK_MS,
	STARTUP_GRACE_MS
} from './buckets';
import { desiredContainer, desiredState } from './testing';

const KEY_A = { id: `GK${'a'.repeat(24)}`, secret: 'a'.repeat(64) };
const KEY_B = { id: `GK${'b'.repeat(24)}`, secret: 'b'.repeat(64) };
const BUCKET = 'tl-0000000001-0000000002';

/** Garage's CLI as the agent sees it through `docker exec`: one bucket store, one key store. */
function fakeGarage() {
	const buckets = new Map<string, { objects: number; allowed: Set<string> }>();
	const keys = new Map<string, string>();
	const calls: string[] = [];
	/** Makes the next call whose command starts with this fail. */
	const failing = new Set<string>();
	const exec = async (container: string, cmd: string[]) => {
		const [bin, ...args] = cmd;
		const line = args.join(' ');
		calls.push(line);
		expect(bin).toBe('/garage');
		for (const prefix of failing) {
			if (line.startsWith(prefix)) return { exitCode: 1, output: `Error: ${prefix} broke\n` };
		}
		const [group, verb] = args;
		if (group === 'bucket' && verb === 'info') {
			const bucket = buckets.get(args[2]!);
			if (!bucket) return { exitCode: 1, output: 'Error: Bucket not found\n' };
			return {
				exitCode: 0,
				output: `==== BUCKET INFORMATION ====\nBucket:          ${args[2]}\nCreated:  2026-12-09\n\nSize:            1.5 MB (1.4 MiB)\nObjects:         ${bucket.objects}\n`
			};
		}
		if (group === 'bucket' && verb === 'create') {
			buckets.set(args[2]!, { objects: 0, allowed: new Set() });
			return { exitCode: 0, output: '' };
		}
		if (group === 'bucket' && verb === 'allow') {
			const bucket = buckets.get(args[4]!)!;
			bucket.allowed.add(args[6]!);
			return { exitCode: 0, output: '' };
		}
		if (group === 'key' && verb === 'list') {
			const rows = [...keys.keys()].map((id) => `${id}  2026-12-09  tramline  never`);
			return { exitCode: 0, output: ['ID  Created  Name  Expiration', ...rows].join('\n') };
		}
		if (group === 'key' && verb === 'import') {
			expect(args.slice(2, 5)).toEqual(['--yes', '-n', 'tramline']);
			keys.set(args[5]!, args[6]!);
			return { exitCode: 0, output: '' };
		}
		if (group === 'key' && verb === 'delete') {
			expect(args[2]).toBe('--yes');
			keys.delete(args[3]!);
			return { exitCode: 0, output: '' };
		}
		return { exitCode: 1, output: `unknown command ${line}` };
	};
	return { exec, buckets, keys, calls, failing };
}

const garageContainer = (keys = [KEY_A]) =>
	desiredContainer({
		name: 'tl-dep_g-0',
		deploymentId: 'dep_g',
		image: 'dxflrs/garage:v2.6.0',
		bucket: { name: BUCKET, keys }
	});

function running(name = 'tl-dep_g-0', startedAt = '2026-12-09T10:00:00.000Z'): ManagedContainer {
	return {
		name,
		labels: {},
		networks: [],
		status: 'running',
		exitCode: null,
		restartCount: 0,
		startedAt
	};
}

const T0 = Date.parse('2026-12-09T10:05:00.000Z');

function setup() {
	const garage = fakeGarage();
	let now = T0;
	const logs: string[] = [];
	const keeper = new BucketKeeper(
		{ exec: garage.exec },
		{ now: () => now, log: (line) => logs.push(line) }
	);
	return { garage, keeper, logs, tick: (ms: number) => (now += ms) };
}

describe("Garage's CLI output", () => {
	it('finds key IDs at the start of key list rows, and nothing else', () => {
		const ids = parseKeyList(
			`ID                            Created     Name      Expiration\n${KEY_A.id}  2026-12-09  tramline  never\nGKshort  x\n  ${KEY_B.id} 2026 tramline never\n`
		);
		expect([...ids]).toEqual([KEY_A.id, KEY_B.id]);
	});

	it('reads sizes in SI and IEC units', () => {
		expect(parseSize('512 B')).toBe(512);
		expect(parseSize('1.5 MB')).toBe(1_500_000);
		expect(parseSize('2 KiB')).toBe(2048);
		expect(parseSize('1 GiB')).toBe(1024 ** 3);
		expect(parseSize('lots')).toBeNull();
	});

	it('reads objects and size from bucket info', () => {
		expect(parseBucketInfo('Size:   12.0 KB (11.7 KiB)\nObjects:   3\n')).toEqual({
			objects: 3,
			bytes: 12_000
		});
		expect(parseBucketInfo('nothing useful')).toEqual({ objects: null, bytes: null });
	});
});

describe('loading keys into Garage', () => {
	it('makes the bucket, imports each key and lets it read and write only that bucket', async () => {
		const { garage, keeper } = setup();
		await keeper.sync(desiredState([garageContainer([KEY_A, KEY_B])]), [running()]);

		expect(garage.buckets.get(BUCKET)?.allowed).toEqual(new Set([KEY_A.id, KEY_B.id]));
		expect(garage.keys.get(KEY_A.id)).toBe(KEY_A.secret);
		expect(garage.calls).toContain(`bucket allow --read --write ${BUCKET} --key ${KEY_A.id}`);
		expect(keeper.report).toEqual([
			{
				container: 'tl-dep_g-0',
				deploymentId: 'dep_g',
				bucket: BUCKET,
				ready: true,
				keys: [KEY_A.id, KEY_B.id],
				objects: 0,
				bytes: 1_500_000,
				error: null
			}
		]);
	});

	it('does nothing more until what is wanted changes, or a while has passed', async () => {
		const { garage, keeper, tick } = setup();
		const desired = desiredState([garageContainer()]);
		await keeper.sync(desired, [running()]);
		const calls = garage.calls.length;

		await keeper.sync(desired, [running()]);
		expect(garage.calls).toHaveLength(calls);

		tick(RECHECK_MS);
		garage.buckets.get(BUCKET)!.objects = 7;
		await keeper.sync(desired, [running()]);
		expect(garage.calls.length).toBeGreaterThan(calls);
		// an existing key isn't imported again
		expect(garage.calls.filter((c) => c.startsWith('key import'))).toHaveLength(1);
		expect(keeper.report[0]!.objects).toBe(7);
	});

	it('deletes keys no longer wanted', async () => {
		const { garage, keeper, logs } = setup();
		await keeper.sync(desiredState([garageContainer([KEY_A, KEY_B])]), [running()]);
		await keeper.sync(desiredState([garageContainer([KEY_B])]), [running()]);

		expect([...garage.keys.keys()]).toEqual([KEY_B.id]);
		expect(keeper.report[0]!.keys).toEqual([KEY_B.id]);
		expect(logs).toEqual([`bucket ${BUCKET}: deleted key ${KEY_A.id}`]);
	});

	it('checks again when the container restarts', async () => {
		const { garage, keeper } = setup();
		const desired = desiredState([garageContainer()]);
		await keeper.sync(desired, [running()]);
		const calls = garage.calls.length;
		await keeper.sync(desired, [running('tl-dep_g-0', '2026-12-09T10:04:00.000Z')]);
		expect(garage.calls.length).toBeGreaterThan(calls);
	});

	it('leaves containers alone that are not running, or not a bucket', async () => {
		const { garage, keeper } = setup();
		await keeper.sync(desiredState([garageContainer(), desiredContainer()]), [
			{ ...running(), status: 'restarting' },
			running('tl-dep_1-0')
		]);
		expect(garage.calls).toEqual([]);
		expect(keeper.report).toEqual([]);
	});

	it('forgets a container once it is no longer wanted', async () => {
		const { keeper } = setup();
		await keeper.sync(desiredState([garageContainer()]), [running()]);
		expect(keeper.report).toHaveLength(1);
		await keeper.sync(desiredState([]), [running()]);
		expect(keeper.report).toEqual([]);
	});

	it('reports a failure, without keys, and tries again next time', async () => {
		const { garage, keeper } = setup();
		const desired = desiredState([garageContainer()]);
		garage.failing.add('key import');
		await keeper.sync(desired, [running()]);
		expect(keeper.report[0]).toMatchObject({
			ready: false,
			keys: [],
			error: `loading key ${KEY_A.id}: Error: key import broke`
		});

		garage.failing.clear();
		await keeper.sync(desired, [running()]);
		expect(keeper.report[0]).toMatchObject({ ready: true, keys: [KEY_A.id], error: null });
	});

	it('keeps quiet about failures while Garage is starting', async () => {
		const { garage, keeper } = setup();
		garage.failing.add('bucket');
		await keeper.sync(desiredState([garageContainer()]), [
			running('tl-dep_g-0', new Date(T0 - STARTUP_GRACE_MS / 2).toISOString())
		]);
		expect(keeper.report[0]).toMatchObject({ ready: false, error: null });
	});

	it.each([
		['bucket create', 'making bucket'],
		['key list', 'listing keys'],
		['bucket allow', `letting key ${KEY_A.id} use`]
	])('names the step that failed: %s', async (command, step) => {
		const { garage, keeper } = setup();
		garage.failing.add(command);
		await keeper.sync(desiredState([garageContainer()]), [running()]);
		expect(keeper.report[0]!.error).toContain(step);
	});

	it('names a failure to read the bucket it just made, or to delete a key', async () => {
		const { garage, keeper } = setup();
		let infos = 0;
		const exec = garage.exec;
		const flaky = new BucketKeeper({
			exec: async (container, cmd) =>
				cmd[2] === 'info' && ++infos > 0 ? { exitCode: 1, output: '' } : exec(container, cmd)
		});
		await flaky.sync(desiredState([garageContainer()]), [running()]);
		expect(flaky.report[0]!.error).toBe(`reading bucket ${BUCKET}: Garage gave no reason`);

		await keeper.sync(desiredState([garageContainer([KEY_A, KEY_B])]), [running()]);
		garage.failing.add('key delete');
		await keeper.sync(desiredState([garageContainer([KEY_B])]), [running()]);
		expect(keeper.report[0]!.error).toContain(`deleting key ${KEY_A.id}`);
	});
});
