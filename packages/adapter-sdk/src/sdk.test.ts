import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	AdapterError,
	cloudInit,
	conformance,
	storageConformance,
	credentialFields,
	defineAdapter,
	fakeAdapter,
	FAKE_TOKEN,
	mergeCredentials,
	publicCredentials,
	type ComputeAdapter
} from './index';

const good = { apiToken: FAKE_TOKEN, project: 'default' };

describe('the fake adapter', () => {
	it('passes the conformance suite, enrollment included', async () => {
		const { adapter, machines, restartCalls } = fakeAdapter();
		let enrolled = '';
		const steps = await conformance(adapter, {
			credentials: good,
			invalidCredentials: { apiToken: 'wrong', project: 'default' },
			enrolled: async (spec) => {
				enrolled = spec.name;
			},
			pollMs: 1
		});
		expect(steps).toContain('no orphans');
		expect(steps).toContain('setEdge');
		expect(steps).toContain('setPorts');
		expect(steps).toContain('the machine enrolled');
		expect(steps).toContain('restart');
		expect(restartCalls).toHaveLength(1);
		expect(enrolled).toMatch(/^conformance-/);
		expect(machines.size).toBe(0);
	});

	it('refuses bad tokens and unknown sizes with messages a person can act on', async () => {
		const { adapter } = fakeAdapter();
		await expect(adapter.validate({ apiToken: 'nope', project: 'p' })).rejects.toThrow(
			AdapterError
		);
		await expect(
			adapter.createNode(good, {
				name: 'n',
				region: 'fake-1',
				offer: 'huge',
				install: { url: 'u', token: 't', command: 'c' },
				userData: '',
				seedUrl: ''
			})
		).rejects.toThrow('No size huge in fake-1');
		expect(await adapter.listOffers(good, 'elsewhere')).toEqual([]);
	});
});

describe("the fake adapter's object storage", () => {
	it('makes buckets, issues keys limited to one, and deletes only empty buckets', async () => {
		const { adapter, buckets, keys, storageCalls } = fakeAdapter();
		const storage = adapter.storage!;
		const files = { name: 'tl-a-b', region: 'fake-1' };
		expect(storage.keyScope).toBe('service');
		expect(storage.endpoint('fake-1')).toBe('https://fake-1.storage.fake.invalid');
		expect(await storage.listRegions(good)).toEqual([{ id: 'fake-1', name: 'Fake Region 1' }]);
		await expect(storage.issueKey(good, files, 'k')).rejects.toThrow('There is no bucket tl-a-b');

		await storage.createBucket(good, files);
		await storage.createBucket(good, files);
		const key = await storage.issueKey(good, files, 'svc');
		expect(keys.get(key.id)).toMatchObject({ bucket: 'tl-a-b', accessKeyId: key.accessKeyId });

		buckets.get('tl-a-b')!.objects = 2;
		expect(await storage.usage(good, files)).toEqual({ objects: 2, bytes: 0 });
		await expect(storage.deleteBucket(good, files)).rejects.toThrow("tl-a-b isn't empty");
		await storage.emptyBucket(good, files);
		await storage.revokeKey(good, files, key.id);
		await storage.deleteBucket(good, files);
		await storage.emptyBucket(good, files);
		expect(buckets.size).toBe(0);
		expect(keys.size).toBe(0);
		await expect(storage.usage(good, files)).rejects.toThrow('There is no bucket');
		await expect(storage.createBucket({ apiToken: 'no', project: 'p' }, files)).rejects.toThrow(
			AdapterError
		);
		expect(storageCalls).toEqual([
			'issue tl-a-b k',
			'create tl-a-b',
			'create tl-a-b',
			'issue tl-a-b svc',
			'delete tl-a-b',
			'empty tl-a-b',
			`revoke tl-a-b ${key.id}`,
			'delete tl-a-b',
			'empty tl-a-b'
		]);
	});
});

/** The fake, with one part broken. */
function broken(patch: Partial<ComputeAdapter<typeof good>>) {
	const { adapter } = fakeAdapter();
	return defineAdapter({ ...adapter, ...patch });
}

describe('edge ports', () => {
	it('opens and closes them per machine, idempotently, and records each call', async () => {
		const { adapter, edges, edgeCalls } = fakeAdapter();
		const machine = await adapter.createNode(good, {
			name: 'edge',
			region: 'fake-1',
			offer: 'small',
			install: { url: 'u', token: 't', command: 'c' },
			userData: '',
			seedUrl: ''
		});
		await adapter.setEdge!(good, machine.id, true);
		await adapter.setEdge!(good, machine.id, true);
		expect([...edges]).toEqual([machine.id]);
		await adapter.setEdge!(good, machine.id, false);
		expect(edges.size).toBe(0);
		expect(edgeCalls).toEqual([
			{ id: machine.id, open: true },
			{ id: machine.id, open: true },
			{ id: machine.id, open: false }
		]);
		await expect(adapter.setEdge!(good, 'fake-99', true)).rejects.toThrow('no machine fake-99');
		await expect(adapter.setEdge!(good, 'fake-99', false)).resolves.toBeUndefined();
		await expect(
			adapter.setEdge!({ apiToken: 'x', project: 'p' }, machine.id, true)
		).rejects.toThrow(AdapterError);
	});
});

describe('public ports', () => {
	it('replaces what is open to a machine, and forgets it with the machine', async () => {
		const { adapter, ports, portCalls } = fakeAdapter();
		const machine = await adapter.createNode(good, {
			name: 'mail',
			region: 'fake-1',
			offer: 'small',
			install: { url: 'u', token: 't', command: 'c' },
			userData: '',
			seedUrl: ''
		});
		const mail = { port: 25, allow: ['0.0.0.0/0'] };
		const admin = { port: 9443, allow: ['203.0.113.7'] };
		await adapter.setPorts!(good, machine.id, [mail, admin]);
		await adapter.setPorts!(good, machine.id, [admin]);
		expect(ports.get(machine.id)).toEqual([admin]);
		await adapter.setPorts!(good, machine.id, []);
		expect(ports.size).toBe(0);
		expect(portCalls.map((c) => c.ports.length)).toEqual([2, 1, 0]);

		await adapter.setPorts!(good, machine.id, [mail]);
		await adapter.destroyNode(good, machine.id);
		expect(ports.size).toBe(0);
		await expect(adapter.setPorts!(good, machine.id, [mail])).rejects.toThrow('no machine');
		await expect(adapter.setPorts!(good, machine.id, [])).resolves.toBeUndefined();
	});
});

describe('the conformance suite', () => {
	it('catches publicPorts without setPorts', async () => {
		await expect(
			conformance(broken({ setPorts: undefined }), { credentials: good })
		).rejects.toThrow('there is no setPorts');
	});

	it('catches edgePorts without setEdge', async () => {
		await expect(
			conformance(broken({ setEdge: undefined }), { credentials: good })
		).rejects.toThrow('there is no setEdge');
	});

	it('catches restart without a restart method', async () => {
		await expect(
			conformance(broken({ restart: undefined }), { credentials: good })
		).rejects.toThrow('there is no restart');
	});

	it('catches resize without a resize method, and one that says nothing of what it does', async () => {
		await expect(conformance(broken({ resize: undefined }), { credentials: good })).rejects.toThrow(
			'there is no resize'
		);
		const { adapter } = fakeAdapter();
		const quiet = { ...adapter, capabilities: { ...adapter.capabilities, resize: undefined } };
		await expect(conformance(quiet, { credentials: good })).rejects.toThrow(
			'capabilities.resize says nothing'
		);
	});

	it('the fake resizes a machine to another of its sizes, and refuses an unknown one', async () => {
		const { adapter, machines, resizeCalls } = fakeAdapter({
			extraOffers: [
				{
					id: 'medium',
					name: 'Medium',
					vcpus: 4,
					memoryMb: 8192,
					diskGb: 80,
					arch: 'amd64',
					gpu: null,
					hourly: 0.02,
					spotHourly: null,
					egressPerGb: 0.01
				}
			]
		});
		const machine = await adapter.createNode(good, {
			name: 'grows',
			region: 'fake-1',
			offer: 'small',
			install: { url: 'u', token: 't', command: 'c' },
			userData: '',
			seedUrl: ''
		});
		await adapter.resize!(good, machine.id, 'medium');
		expect(resizeCalls).toEqual([{ id: machine.id, offer: 'medium' }]);
		expect(machines.get(machine.id)!.spec.offer).toBe('medium');
		await expect(adapter.resize!(good, machine.id, 'huge')).rejects.toThrow('No size huge');
		await expect(adapter.resize!(good, 'fake-99', 'medium')).rejects.toThrow('no machine');
	});

	it('catches a machine that outlives destroyNode', async () => {
		const adapter = broken({ destroyNode: async () => {} });
		await expect(
			conformance(adapter, { credentials: good, goneWithinMs: 5, pollMs: 1 })
		).rejects.toThrow('still there after destroyNode (an orphan)');
	});

	it('catches offers that break the contract', async () => {
		const gpuless = { ...fakeAdapter().adapter.capabilities, gpus: false };
		await expect(
			conformance(broken({ capabilities: gpuless }), { credentials: good })
		).rejects.toThrow('capabilities.gpus is false');
		await expect(
			conformance(broken({ listOffers: async () => [{ id: 'x' }] as never }), { credentials: good })
		).rejects.toThrow("listOffers doesn't match the contract");
	});

	it('catches validate accepting anything, and lost machines', async () => {
		await expect(
			conformance(broken({ validate: async () => {} }), {
				credentials: good,
				invalidCredentials: { apiToken: 'x', project: 'p' }
			})
		).rejects.toThrow('validate accepted the invalid credentials');
		const { adapter, machines } = fakeAdapter();
		await expect(
			conformance(defineAdapter({ ...adapter, getNode: async () => null }), { credentials: good })
		).rejects.toThrow('getNode lost it');
		// the machine it created is destroyed even though a check failed
		expect(machines.size).toBe(0);
	});

	it('checks regions, ids and the instructions of adapters that cannot provision', async () => {
		await expect(
			conformance(broken({ listRegions: async () => [] }), { credentials: good })
		).rejects.toThrow('no regions');
		await expect(
			conformance(fakeAdapter().adapter, { credentials: good, region: 'mars' })
		).rejects.toThrow("Region mars isn't among");
		const { adapter } = fakeAdapter();
		await expect(
			conformance(defineAdapter({ ...adapter, meta: { ...adapter.meta, id: 'Fake' } }), {
				credentials: good
			})
		).rejects.toThrow('must be lowercase');
		const noAuto = { ...adapter.capabilities, autoProvision: false };
		await expect(
			conformance(broken({ capabilities: noAuto }), { credentials: good })
		).rejects.toThrow('must say what to do instead');
	});
});

describe('credential forms', () => {
	const schema = z.object({
		apiToken: z.string().min(1).meta({ title: 'API token', secret: true }),
		endpoint: z.string().url().meta({ placeholder: 'https://pve.lan:8006' }),
		verifyTls: z.boolean().default(true),
		port: z.number().int().optional(),
		tier: z.enum(['basic', 'pro'])
	});

	it('describes each field for a generated form', () => {
		expect(credentialFields(schema)).toEqual([
			expect.objectContaining({
				key: 'apiToken',
				label: 'API token',
				secret: true,
				required: true
			}),
			expect.objectContaining({
				key: 'endpoint',
				label: 'Endpoint',
				placeholder: 'https://pve.lan:8006'
			}),
			expect.objectContaining({
				key: 'verifyTls',
				type: 'boolean',
				default: true,
				required: false
			}),
			expect.objectContaining({ key: 'port', type: 'number', required: false }),
			expect.objectContaining({ key: 'tier', type: 'enum', options: ['basic', 'pro'] })
		]);
		expect(() => credentialFields(z.string())).toThrow('object schema');
	});

	it('never shows secrets, and keeps a saved one left blank', () => {
		const saved = { apiToken: 'secret', endpoint: 'https://a.test', verifyTls: true, tier: 'pro' };
		expect(publicCredentials(schema, saved)).toEqual({
			endpoint: 'https://a.test',
			verifyTls: true,
			tier: 'pro'
		});
		expect(
			mergeCredentials(
				schema,
				{ apiToken: '', endpoint: 'https://b.test', tier: 'pro', port: '' },
				saved
			)
		).toEqual({ apiToken: 'secret', endpoint: 'https://b.test', verifyTls: true, tier: 'pro' });
		expect(() =>
			mergeCredentials(schema, { endpoint: 'https://b.test', tier: 'pro' }, null)
		).toThrow();
	});
});

describe('cloud-init', () => {
	it('installs Docker when missing, then enrolls with the token, quoted', () => {
		const data = cloudInit({ url: 'https://t.test', token: "tljoin_a'b" });
		expect(data.startsWith('#cloud-config\n')).toBe(true);
		expect(data).toContain('apt-get install -yq docker.io curl');
		expect(data).toContain(`--token 'tljoin_a'"'"'b'`);
		expect(data).toContain('runcmd:\n  - [sh, /run/tramline-enroll.sh]');
	});

	it('sets up the QEMU guest agent only where the VM has its channel, without failing enrollment', () => {
		const data = cloudInit({ url: 'https://t.test', token: 'tljoin_x' });
		expect(data).toContain('if [ -e /dev/virtio-ports/org.qemu.guest_agent.0 ]');
		expect(data).toContain('|| echo "tramline: could not set up the QEMU guest agent" >&2');
		// the guest agent comes after Docker and before enrolling
		expect(data.indexOf('qemu-guest-agent')).toBeGreaterThan(data.indexOf('docker.io'));
		expect(data.indexOf('qemu-guest-agent')).toBeLessThan(data.indexOf('/install.sh'));
	});
});

describe('the storage conformance suite', () => {
	it("passes the fake adapter's storage, leaving nothing behind", async () => {
		const { adapter, buckets, keys, storageCalls } = fakeAdapter();
		const steps = await storageConformance(adapter, { credentials: good });
		expect(steps).toEqual([
			'storage regions and endpoint',
			'storage prices',
			'createBucket',
			'issueKey',
			'usage',
			'revokeKey',
			'emptyBucket and deleteBucket'
		]);
		expect(buckets.size).toBe(0);
		expect(keys.size).toBe(0);
		expect(storageCalls[0]).toMatch(/^create tl-conformance-/);
	});

	it('uses the key when asked, on a second bucket too', async () => {
		const { adapter, buckets } = fakeAdapter();
		const seen: string[] = [];
		const steps = await storageConformance(adapter, {
			credentials: good,
			bucket: 'tl-conformance-fixed',
			useKey: async ({ endpoint, bucket, otherBucket, key }) => {
				seen.push(endpoint, bucket.name, otherBucket.name, key.accessKeyId);
			}
		});
		expect(steps).toContain('the key reads and writes its bucket, and only it');
		expect(seen).toEqual([
			'https://fake-1.storage.fake.invalid',
			'tl-conformance-fixed',
			'tl-conformance-fixed-x',
			'FAKEKEY000001'
		]);
		expect(buckets.size).toBe(0);
	});

	it('fails an adapter without storage, or a region it lacks', async () => {
		const { adapter } = fakeAdapter();
		await expect(
			storageConformance({ ...adapter, storage: undefined }, { credentials: good })
		).rejects.toThrow('fake has no storage');
		await expect(
			storageConformance(adapter, { credentials: good, region: 'mars-1' })
		).rejects.toThrow("mars-1 isn't one of the storage regions");
	});
});
