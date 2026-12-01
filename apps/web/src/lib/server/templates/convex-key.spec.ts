import { describe, expect, it } from 'vitest';
import {
	aes128GcmSivSeal,
	encodeAdminKeyProto,
	issueConvexAdminKey,
	kbkdfCtrHmacSha256
} from './convex-key';

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');

describe('RFC 8452 AES-128-GCM-SIV', () => {
	// Official test vectors from RFC 8452 Appendix C.1 (AEAD_AES_128_GCM_SIV)
	it('matches RFC 8452 Appendix C.1 vector 1 (empty AAD and plaintext)', () => {
		const key = hex('01000000000000000000000000000000');
		const nonce = hex('030000000000000000000000');
		const out = aes128GcmSivSeal(key, nonce, Buffer.alloc(0), Buffer.alloc(0));
		expect(out.toString('hex')).toBe('dc20e2d83f25705bb49e439eca56de25');
	});

	it('matches RFC 8452 Appendix C.1 vector 2 (8-byte plaintext, empty AAD)', () => {
		const key = hex('01000000000000000000000000000000');
		const nonce = hex('030000000000000000000000');
		const plaintext = hex('0100000000000000');
		const out = aes128GcmSivSeal(key, nonce, Buffer.alloc(0), plaintext);
		expect(out.toString('hex')).toBe('b5d839330ac7b786578782fff6013b815b287c22493a364c');
	});

	it('matches RFC 8452 Appendix C.1 vector (1-byte AAD and 8-byte plaintext)', () => {
		const key = hex('01000000000000000000000000000000');
		const nonce = hex('030000000000000000000000');
		const aad = hex('01');
		const plaintext = hex('0200000000000000');
		const out = aes128GcmSivSeal(key, nonce, aad, plaintext);
		expect(out.toString('hex')).toBe('1e6daba35669f4273b0a1a2560969cdf790d99759abd1508');
	});

	it('matches RFC 8452 Appendix C.1 vector (1-byte AAD and 32-byte multi-block plaintext)', () => {
		const key = hex('01000000000000000000000000000000');
		const nonce = hex('030000000000000000000000');
		const aad = hex('01');
		const plaintext = hex('0200000000000000000000000000000003000000000000000000000000000000');
		const out = aes128GcmSivSeal(key, nonce, aad, plaintext);
		expect(out.toString('hex')).toBe(
			'620048ef3c1e73e57e02bb8562c416a319e73e4caac8e96a1ecb2933145a1d71e6af6a7f87287da059a71684ed3498e1'
		);
	});
});

describe('Convex admin key issuance', () => {
	it('derives 16 bytes with NIST SP 800-108 counter-mode KBKDF-HMAC-SHA256', () => {
		const key = kbkdfCtrHmacSha256(Buffer.alloc(32, 0x42), Buffer.from('admin key'), 16);
		expect(key).toHaveLength(16);
		// Multi-block expansion (> 32 bytes) also produces the requested length
		expect(kbkdfCtrHmacSha256(Buffer.alloc(32, 0x42), Buffer.from('admin key'), 48)).toHaveLength(
			48
		);
	});

	it('encodes convex_keys.AdminKey proto3 with issued_s and member_id=0', () => {
		const bytes = encodeAdminKeyProto(1_700_000_000, 0);
		// field 2 (0x10) varint(1700000000 = 0x6553f100 -> 80 e2 cf aa 06) + field 3 (0x18) varint(0)
		expect(bytes.toString('hex')).toBe('1080e2cfaa061800');
		expect(encodeAdminKeyProto(1_700_000_000).toString('hex')).toBe('1080e2cfaa061800');
	});

	it('formats a valid self-hosted admin key accepted by yoji and Convex CLI', () => {
		const secret = '0123456789abcdef'.repeat(4);
		const nonce = hex('00112233445566778899aabb');
		const key = issueConvexAdminKey('yoji', secret, new Date('2026-12-01T00:00:00Z'), nonce);
		const [name, payload] = key.split('|');
		expect(name).toBe('yoji');
		// version (1B = 01) + nonce (12B) + proto (8B) + tag (16B) = 37 bytes = 74 hex chars
		expect(payload).toMatch(/^0100112233445566778899aabb[0-9a-f]{48}$/);
		// Matches yoji's self-hosted admin key format regex
		expect(key).toMatch(/^(?:([a-z]+):)?([^|\s]+)\|(\S+)$/);

		// Default now & random nonce also produce valid unique keys
		const keyA = issueConvexAdminKey('yoji', secret);
		const keyB = issueConvexAdminKey('yoji', secret);
		expect(keyA).not.toBe(keyB);
		expect(keyA).toMatch(/^yoji\|01[0-9a-f]{72}$/);
	});

	it('rejects non-64-char hex INSTANCE_SECRET and invalid INSTANCE_NAME', () => {
		const secret = '0123456789abcdef'.repeat(4);
		expect(() => issueConvexAdminKey('yoji', 'not-hex')).toThrow(/64-character hex/);
		expect(() => issueConvexAdminKey('bad|name', secret)).toThrow(/INSTANCE_NAME/);
		expect(() => issueConvexAdminKey('', secret)).toThrow(/INSTANCE_NAME/);
	});
});
