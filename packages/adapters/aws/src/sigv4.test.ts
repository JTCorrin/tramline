import { describe, expect, it } from 'vitest';
import { amzDate, presignV4, signV4 } from './sigv4';

/**
 * AWS's published Signature Version 4 test suite (aws-sig-v4-test-suite):
 * its example key, signing on 2015-08-30 at 12:36:00 UTC for `service` in
 * us-east-1. The expected Authorization headers are the suite's own.
 */
const key = {
	accessKeyId: 'AKIDEXAMPLE',
	secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
};
const now = new Date('2015-08-30T12:36:00Z');
const url = new URL('https://example.amazonaws.com/');
const sign = (input: Partial<Parameters<typeof signV4>[0]>) =>
	signV4({ key, region: 'us-east-1', service: 'service', url, body: '', now, ...input });

describe('SigV4', () => {
	it('signs get-vanilla as the test suite does', () => {
		expect(sign({ method: 'GET' })).toEqual({
			host: 'example.amazonaws.com',
			'x-amz-date': '20150830T123600Z',
			authorization:
				'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31'
		});
	});

	it('signs post-vanilla as the test suite does', () => {
		expect(sign({}).authorization).toBe(
			'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b'
		);
	});

	it('signs post-x-www-form-urlencoded, with its body and content type, as the test suite does', () => {
		const headers = sign({
			body: 'Param1=value1',
			headers: { 'content-type': 'application/x-www-form-urlencoded' }
		});
		expect(headers['content-type']).toBe('application/x-www-form-urlencoded');
		expect(headers.authorization).toBe(
			'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a'
		);
	});

	it('writes dates without separators or milliseconds', () => {
		expect(amzDate(new Date('2026-01-02T03:04:05.678Z'))).toBe('20260102T030405Z');
	});
});

describe('presigned URLs', () => {
	it("match AWS's worked example", () => {
		// https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
		const url = presignV4({
			key: {
				accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
				secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
			},
			region: 'us-east-1',
			service: 's3',
			url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
			method: 'GET',
			expiresSeconds: 86400,
			now: new Date('2013-05-24T00:00:00Z')
		});
		expect(url.searchParams.get('X-Amz-Signature')).toBe(
			'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'
		);
		expect(url.searchParams.get('X-Amz-Credential')).toBe(
			'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request'
		);
	});
});
