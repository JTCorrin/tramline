import { createCipheriv, createHmac, randomBytes } from 'node:crypto';

/**
 * Generates self-hosted Convex admin keys (`<instance_name>|<hex>`) directly
 * from `INSTANCE_NAME` and a 32-byte hex `INSTANCE_SECRET`, matching Convex's
 * `crates/keybroker` (`KeyBroker::issue_admin_key(MemberId(0))`):
 *
 * 1. NIST SP 800-108 KBKDF-CTR-HMAC-SHA256 (`aws_lc_rs::kdf::kbkdf_ctr_hmac`)
 *    with label `"admin key"` -> 16-byte AES-128-GCM-SIV key.
 * 2. Proto3 encoding of `convex_keys.AdminKey { issued_s, identity: member_id(0) }`.
 * 3. RFC 8452 AES-128-GCM-SIV seal with `version = 1`, `aad = [1]`, random 12-byte nonce.
 * 4. Output: `${instanceName}|${hex(version || nonce || ciphertext || tag)}`.
 */

const ADMIN_KEY_VERSION = 1;
const ADMIN_KEY_PURPOSE = Buffer.from('admin key', 'utf8');
/** Polynomial mask for x^-1 mod (x^128 + x^127 + x^126 + x^121 + 1) in little-endian bit order. */
const POLYVAL_X_INV = 0xe1000000000000000000000000000000n;

function aes128EcbBlock(key: Buffer, block: Buffer): Buffer {
	const cipher = createCipheriv('aes-128-ecb', key, null);
	cipher.setAutoPadding(false);
	return Buffer.concat([cipher.update(block), cipher.final()]);
}

/** NIST SP 800-108 counter-mode KBKDF with HMAC-SHA256 (`[i]_32be || info`). */
export function kbkdfCtrHmacSha256(secret: Buffer, info: Buffer, outLen: number): Buffer {
	const chunks: Buffer[] = [];
	const counter = Buffer.alloc(4);
	let produced = 0;
	for (let i = 1; produced < outLen; i++) {
		counter.writeUInt32BE(i, 0);
		const block = createHmac('sha256', secret).update(counter).update(info).digest();
		chunks.push(block);
		produced += block.length;
	}
	return Buffer.concat(chunks).subarray(0, outLen);
}

function readLe128(buf: Buffer, offset = 0): bigint {
	const lo = buf.readBigUInt64LE(offset);
	const hi = buf.readBigUInt64LE(offset + 8);
	return (hi << 64n) | lo;
}

function writeLe128(value: bigint): Buffer {
	const out = Buffer.alloc(16);
	out.writeBigUInt64LE(value & 0xffffffffffffffffn, 0);
	out.writeBigUInt64LE(value >> 64n, 8);
	return out;
}

/** GF(2^128) multiplication by x^-128 in POLYVAL's polynomial basis (RFC 8452 §3). */
function polyvalDot(a: bigint, b: bigint): bigint {
	let acc = 0n;
	let v = b;
	for (let i = 127; i >= 0; i--) {
		v = v & 1n ? (v >> 1n) ^ POLYVAL_X_INV : v >> 1n;
		if ((a >> BigInt(i)) & 1n) acc ^= v;
	}
	return acc;
}

/** POLYVAL universal hash over 16-byte blocks (RFC 8452 §3). */
export function polyval(hBuf: Buffer, data: Buffer): Buffer {
	const h = readLe128(hBuf);
	let s = 0n;
	for (let offset = 0; offset < data.length; offset += 16) {
		s = polyvalDot(s ^ readLe128(data, offset), h);
	}
	return writeLe128(s);
}

function pad16(buf: Buffer): Buffer {
	const rem = buf.length % 16;
	return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(16 - rem)]);
}

function deriveGcmSivKeys(keyGeneratingKey: Buffer, nonce: Buffer) {
	const halves: Buffer[] = [];
	const input = Buffer.alloc(16);
	nonce.copy(input, 4);
	for (let counter = 0; counter < 4; counter++) {
		input.writeUInt32LE(counter, 0);
		halves.push(aes128EcbBlock(keyGeneratingKey, input).subarray(0, 8));
	}
	return {
		authKey: Buffer.concat([halves[0]!, halves[1]!]),
		encKey: Buffer.concat([halves[2]!, halves[3]!])
	};
}

function ctrXor(encKey: Buffer, tag: Buffer, input: Buffer): Buffer {
	const out = Buffer.alloc(input.length);
	const counterBlock = Buffer.from(tag);
	counterBlock[15] = counterBlock[15]! | 0x80;
	for (let offset = 0; offset < input.length; offset += 16) {
		const keystream = aes128EcbBlock(encKey, counterBlock);
		const n = Math.min(16, input.length - offset);
		for (let i = 0; i < n; i++) out[offset + i] = input[offset + i]! ^ keystream[i]!;
		counterBlock.writeUInt32LE((counterBlock.readUInt32LE(0) + 1) >>> 0, 0);
	}
	return out;
}

function computeGcmSivTag(
	authKey: Buffer,
	encKey: Buffer,
	nonce: Buffer,
	aad: Buffer,
	plaintext: Buffer
): Buffer {
	const lengths = Buffer.alloc(16);
	lengths.writeBigUInt64LE(BigInt(aad.length) * 8n, 0);
	lengths.writeBigUInt64LE(BigInt(plaintext.length) * 8n, 8);
	const s = polyval(authKey, Buffer.concat([pad16(aad), pad16(plaintext), lengths]));
	for (let i = 0; i < 12; i++) s[i] = s[i]! ^ nonce[i]!;
	s[15] = s[15]! & 0x7f;
	return aes128EcbBlock(encKey, s);
}

/** RFC 8452 AES-128-GCM-SIV authenticated encryption (returns `ciphertext || tag`). */
export function aes128GcmSivSeal(
	key: Buffer,
	nonce: Buffer,
	aad: Buffer,
	plaintext: Buffer
): Buffer {
	const { authKey, encKey } = deriveGcmSivKeys(key, nonce);
	const tag = computeGcmSivTag(authKey, encKey, nonce, aad, plaintext);
	const ciphertext = ctrXor(encKey, tag, plaintext);
	return Buffer.concat([ciphertext, tag]);
}

function encodeVarint(value: bigint): Buffer {
	const bytes: number[] = [];
	let v = value;
	do {
		let byte = Number(v & 0x7fn);
		v >>= 7n;
		if (v > 0n) byte |= 0x80;
		bytes.push(byte);
	} while (v > 0n);
	return Buffer.from(bytes);
}

/** Proto3 encoding of `convex_keys.AdminKey { issued_s, identity: MemberId(memberId) }`. */
export function encodeAdminKeyProto(issuedSeconds: number, memberId = 0): Buffer {
	return Buffer.concat([
		Buffer.from([0x10]), // field 2 (issued_s), varint
		encodeVarint(BigInt(Math.floor(issuedSeconds))),
		Buffer.from([0x18]), // field 3 (oneof identity.member_id), varint
		encodeVarint(BigInt(memberId))
	]);
}

/** Issues a Convex self-hosted admin key for `instanceName` from its 64-char hex `INSTANCE_SECRET`. */
export function issueConvexAdminKey(
	instanceName: string,
	instanceSecretHex: string,
	now = new Date(),
	nonce: Buffer = randomBytes(12)
): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(instanceName)) {
		throw new Error(
			'Convex INSTANCE_NAME must start with a letter or digit and use only letters, digits, dots, dashes or underscores'
		);
	}
	if (!/^[0-9a-f]{64}$/i.test(instanceSecretHex)) {
		throw new Error('Convex INSTANCE_SECRET must be a 64-character hex string (32 bytes)');
	}
	const secret = Buffer.from(instanceSecretHex, 'hex');
	const derivedKey = kbkdfCtrHmacSha256(secret, ADMIN_KEY_PURPOSE, 16);
	const proto = encodeAdminKeyProto(Math.floor(now.getTime() / 1000), 0);
	const aad = Buffer.from([ADMIN_KEY_VERSION]);
	const sealed = aes128GcmSivSeal(derivedKey, nonce, aad, proto);
	const payload = Buffer.concat([aad, nonce, sealed]).toString('hex');
	return `${instanceName}|${payload}`;
}
