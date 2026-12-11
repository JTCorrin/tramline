import {
	BUCKET_KEY_VARIABLES,
	DEFAULT_SERVICE_CONFIG,
	type BucketKeyVariable,
	type ServiceConfig
} from '@tramline/contracts';
import { randomBytes } from 'node:crypto';

/**
 * Garage, the S3 server a self-hosted bucket runs: one node, its metadata and
 * data on the service's volume. Pinned by digest, a multi-arch index.
 */
export const GARAGE_IMAGE =
	'dxflrs/garage:v2.6.0@sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013';
export const GARAGE_S3_PORT = 3900;
export const GARAGE_REGION = 'garage';
const GARAGE_DIR = '/var/lib/garage';

/**
 * Garage's configuration. Only the S3 API listens beyond the container (RPC
 * is for the CLI the agent runs inside it); there's no admin API or website
 * endpoint, and buckets are addressed by path, as there's no DNS for
 * `<bucket>.<host>` on the private network.
 */
export const GARAGE_CONFIG = `metadata_dir = "${GARAGE_DIR}/meta"
data_dir = "${GARAGE_DIR}/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "\${{GARAGE_RPC_SECRET}}"

[s3_api]
s3_region = "${GARAGE_REGION}"
api_bind_addr = "0.0.0.0:${GARAGE_S3_PORT}"
`;

/** A self-hosted bucket's service: Garage, as a database template is its image. */
export const garageConfig = (): ServiceConfig => ({
	...DEFAULT_SERVICE_CONFIG,
	source: { type: 'image', image: GARAGE_IMAGE },
	deploy: {
		...DEFAULT_SERVICE_CONFIG.deploy,
		// sets up a one-node layout the first time, and finds it after
		args: ['/garage', 'server', '--single-node'],
		restartPolicy: 'always',
		memoryRequestMb: 128,
		cpuRequest: 0.1,
		files: [{ path: '/etc/garage.toml', content: GARAGE_CONFIG }]
	},
	networking: { ...DEFAULT_SERVICE_CONFIG.networking, port: GARAGE_S3_PORT },
	volume: { mountPath: GARAGE_DIR }
});

/** Garage's own variables: the secret its RPC (and the CLI) use, new in each environment. */
export const garageVariables = () => ({ GARAGE_RPC_SECRET: randomBytes(32).toString('hex') });

/**
 * A bucket's S3 name, from its service and environment: lowercase, unique,
 * and the same every time it's worked out, so nothing has to store it before
 * the bucket exists.
 */
/**
 * The service ID the object browser's key is kept under: a key to the bucket
 * for Tramline itself, made when someone first browses it and revoked once
 * nobody has for a day (or the bucket goes). Service IDs never look like it.
 */
export const BROWSER_KEY = 'browser';
/** The object browser's key is revoked once it's gone unused this long. */
export const BROWSER_KEY_IDLE_MS = 24 * 3600_000;
/**
 * The `serviceId` of the key backups use when an organization's backup
 * storage is a canvas bucket: kept while it's the backup storage.
 */
export const BACKUPS_KEY = 'backups';

export function bucketName(serviceId: string, environmentId: string) {
	const tail = (id: string) => id.replace(/[^a-z0-9]/g, '').slice(-10);
	return `tl-${tail(serviceId)}-${tail(environmentId)}`;
}

/** A Garage key, as Garage makes its own: `GK` and 12 random bytes in hex, and a 32-byte secret. */
export const garageKey = () => ({
	accessKeyId: `GK${randomBytes(12).toString('hex')}`,
	secretKey: randomBytes(32).toString('hex')
});

/** One service's key to one bucket, in an environment: `<bucket service id>/<service id>`. */
export const grantOf = (bucketServiceId: string, serviceId: string) =>
	`${bucketServiceId}/${serviceId}`;

export function parseGrant(grant: string) {
	const [bucketServiceId, serviceId] = grant.split('/');
	return { bucketServiceId: bucketServiceId!, serviceId: serviceId! };
}

const FIELDS: Record<BucketKeyVariable, 'access' | 'secret'> = {
	S3_ACCESS_KEY_ID: 'access',
	S3_SECRET_ACCESS_KEY: 'secret'
};

export const isBucketKeyVariable = (key: string): key is BucketKeyVariable =>
	(BUCKET_KEY_VARIABLES as readonly string[]).includes(key);

/**
 * What a reference to a bucket's key resolves to in a deployment's snapshot:
 * a stand-in for the key, put in when the deployment's container is sent to
 * its node. Keys are made after the deploy (a provider's can take a while),
 * and are revoked and replaced without changing deployments.
 */
export const keyMarker = (bucketServiceId: string, serviceId: string, key: BucketKeyVariable) =>
	`tl-bucket-key:${bucketServiceId}:${serviceId}:${FIELDS[key]}`;

const MARKER = /tl-bucket-key:([a-z0-9_]+):([a-z0-9_]+):(access|secret)/g;

/** The grants (see `grantOf`) whose keys a resolved environment uses. */
export function grantsIn(env: Record<string, string>) {
	const grants = new Set<string>();
	for (const value of Object.values(env)) {
		for (const match of value.matchAll(MARKER)) grants.add(grantOf(match[1]!, match[2]!));
	}
	return [...grants].sort();
}

/**
 * Puts each grant's key in place of its stand-ins. A grant without a key yet
 * (or any more) gets an empty value: the deployment waits for its keys
 * before it starts, so that only happens to one whose key was revoked.
 */
export function withKeys(
	env: Record<string, string>,
	keyFor: (grant: string) => { accessKeyId: string; secretKey: string } | undefined
) {
	let changed = false;
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		out[name] = value.replace(MARKER, (_, bucketServiceId, serviceId, field) => {
			changed = true;
			const key = keyFor(grantOf(bucketServiceId, serviceId));
			if (!key) return '';
			return field === 'access' ? key.accessKeyId : key.secretKey;
		});
	}
	return changed ? out : env;
}
