import { generateKeyPairSync } from 'node:crypto';

function sshField(bytes: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length);
	return Buffer.concat([length, bytes]);
}

function sshMpint(base64urlValue: string): Buffer {
	const bytes = Buffer.from(base64urlValue, 'base64url');
	return sshField(bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
}

/**
 * Generates an OpenSSH public key whose private half is discarded immediately,
 * for cloud providers that require an SSH key to avoid generating a root password.
 */
export function throwawaySshKey(
	options: { type?: 'ed25519' | 'rsa'; comment?: string } = {}
): string {
	const { type = 'ed25519', comment = 'tramline-no-login' } = options;
	if (type === 'rsa') {
		const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
		const jwk = publicKey.export({ format: 'jwk' });
		const blob = Buffer.concat([
			sshField(Buffer.from('ssh-rsa')),
			sshMpint(jwk.e!),
			sshMpint(jwk.n!)
		]);
		return `ssh-rsa ${blob.toString('base64')} ${comment}`;
	}
	const { publicKey } = generateKeyPairSync('ed25519');
	const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
	const blob = Buffer.concat([sshField(Buffer.from('ssh-ed25519')), sshField(raw)]);
	return `ssh-ed25519 ${blob.toString('base64')} ${comment}`;
}
