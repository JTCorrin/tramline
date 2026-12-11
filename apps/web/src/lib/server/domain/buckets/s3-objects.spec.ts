import { describe, expect, it } from 'vitest';
import { fakeS3Objects } from './fake-s3-objects';
import {
	deleteObjects,
	getObject,
	listFolder,
	locate,
	presignGet,
	putObject,
	type S3Target
} from './s3-objects';

const KEY = {
	accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
	secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
};

const targets: [string, S3Target][] = [
	[
		'a provider (bucket in the host)',
		{
			endpoint: 'https://s3.eu-west-1.amazonaws.com',
			bucket: 'tl-files',
			region: 'eu-west-1',
			pathStyle: false,
			key: KEY
		}
	],
	[
		'Garage (bucket in the path)',
		{
			endpoint: 'http://tl-dep-0:3900',
			bucket: 'tl-files',
			region: 'garage',
			pathStyle: true,
			key: KEY
		}
	]
];

describe.each(targets)('the object browser on %s', (_, target) => {
	const fake = () => fakeS3Objects({ ...target, key: KEY });

	it('puts, lists a folder at a time, fetches and deletes objects, all signed', async () => {
		const s3 = fake();
		const bytes = Buffer.from([0, 1, 2, 250, 255]);
		await putObject(s3.send, target, 'photos/2026/cat & dog.png', bytes, 'image/png');
		await putObject(s3.send, target, 'photos/readme.txt', Buffer.from('hi'), 'text/plain');
		await putObject(s3.send, target, 'top.txt', Buffer.from('top'), 'text/plain');
		expect(s3.objects.get('photos/2026/cat & dog.png')!.body).toEqual(bytes);

		expect(await listFolder(s3.send, target, { prefix: '' })).toEqual({
			folders: ['photos/'],
			objects: [{ key: 'top.txt', size: 3, lastModified: '2026-12-10T12:00:00.000Z' }],
			next: null
		});
		expect(await listFolder(s3.send, target, { prefix: 'photos/' })).toMatchObject({
			folders: ['photos/2026/'],
			objects: [{ key: 'photos/readme.txt', size: 2 }]
		});

		const got = await getObject(s3.send, target, 'photos/2026/cat & dog.png');
		expect(got).toEqual({ body: bytes, contentType: 'image/png' });

		await deleteObjects(s3.send, target, ['photos/readme.txt', 'top.txt']);
		expect([...s3.objects.keys()]).toEqual(['photos/2026/cat & dog.png']);
		expect(s3.requests.every((r) => r.headers.authorization)).toBe(true);
	});

	it('pages through a long folder', async () => {
		const s3 = fake();
		for (let i = 0; i < 5; i++) {
			await putObject(s3.send, target, `log-${i}.txt`, Buffer.from('x'), 'text/plain');
		}
		const first = await listFolder(s3.send, target, { prefix: '', max: 2 });
		expect(first.objects.map((o) => o.key)).toEqual(['log-0.txt', 'log-1.txt']);
		const second = await listFolder(s3.send, target, { prefix: '', max: 2, token: first.next });
		expect(second.objects.map((o) => o.key)).toEqual(['log-2.txt', 'log-3.txt']);
	});

	it("passes on the bucket's own error", async () => {
		const s3 = fake();
		await expect(getObject(s3.send, target, 'missing')).rejects.toThrow(
			'The bucket said: NoSuchKey here'
		);
		const wrong = { ...target, key: { ...KEY, secretAccessKey: 'not-it' } };
		await expect(listFolder(s3.send, wrong, { prefix: '' })).rejects.toThrow(
			'SignatureDoesNotMatch'
		);
	});
});

describe('object keys', () => {
	const target = targets[0]![1];

	it('are encoded once per segment, in the host or the path', () => {
		expect(locate(target, 'a b/c+d').url.toString()).toBe(
			'https://tl-files.s3.eu-west-1.amazonaws.com/a%20b/c%2Bd'
		);
		expect(locate(targets[1]![1], 'x').url.toString()).toBe('http://tl-dep-0:3900/tl-files/x');
	});

	it("can't have . or .. parts, which a URL would swallow", async () => {
		const s3 = fakeS3Objects({ ...target, key: KEY });
		await expect(
			putObject(s3.send, target, 'a/../b', Buffer.from(''), 'text/plain')
		).rejects.toThrow(/`\.` or `\.\.`/);
		expect(s3.requests).toEqual([]);
	});

	it('download from a provider by a link that names the file', () => {
		const url = new URL(presignGet(target, 'reports/q4 final.pdf', 'q4 final.pdf', 300));
		expect(url.host).toBe('tl-files.s3.eu-west-1.amazonaws.com');
		expect(url.pathname).toBe('/reports/q4%20final.pdf');
		expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
		expect(url.searchParams.get('response-content-disposition')).toBe(
			"attachment; filename*=UTF-8''q4%20final.pdf"
		);
	});
});
