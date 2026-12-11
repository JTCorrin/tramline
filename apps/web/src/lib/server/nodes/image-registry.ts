import { REGISTRY_SCRYPT, type DesiredMesh, type DesiredRegistry } from '@tramline/contracts';
import { and, desc, eq, inArray, like, ne } from 'drizzle-orm';
import { scryptSync } from 'node:crypto';
import { randomSecret, type Secrets } from '../crypto';
import type { DbOrTx } from '../db/client';
import { deployment, node } from '../db/schema';
import { notifyNodes } from './bus';
import { meshMembers } from './mesh';
import type { NodeRow } from './registry';

/**
 * The install's image registry. Once there are two nodes, built images go
 * there, so any node can run one without building it again: a deployment
 * can move, spread its replicas, or (with build machines) run somewhere
 * other than where it was built.
 *
 * It runs on one node, not in the control plane: nodes reach each other over
 * the WireGuard mesh, privately and with no limit on what one request
 * carries, while the control plane is often reached through a tunnel that
 * caps request bodies (an image's layers can be far bigger). Every node finds
 * it on its own loopback at the same address, so an image's name is the same
 * wherever it runs. The agent sets that up (`apps/agent/src/converge/registry.ts`).
 *
 * Its storage is a volume on that node, which isn't backed up: every image
 * in it can be built again from its commit, and a lost one costs only that.
 */

/** The registry's port on every node's loopback, and in the mesh (below the services' ports there). */
export const REGISTRY_PORT = 19_500;
export const REGISTRY_ADDRESS = `127.0.0.1:${REGISTRY_PORT}`;
/** Where the mesh delivers to the registry's gate on its node (the agent names it the same). */
export const REGISTRY_GATE_TARGET = 'registry.mesh.tramline.internal:5000';
/**
 * Images the deployments list offers to roll back to: a service's newest in
 * each environment (`list` in domain/deployments shows as many). The
 * registry keeps theirs, and those of deployments still going.
 */
export const REGISTRY_HISTORY = 50;

/** Where a service's built images go, e.g. `127.0.0.1:19500/tramline/svc_1`. */
export const registryRepository = (serviceId: string) =>
	`${REGISTRY_ADDRESS}/tramline/${serviceId}`;

const IMAGE = new RegExp(
	`^${REGISTRY_ADDRESS.replaceAll('.', '\\.')}/(tramline/[a-z0-9_.-]+)@(sha256:[0-9a-f]{64})$`
);

/** An image in the registry, which any node that can reach it may pull: its repository and digest. */
export function registryImage(image: string | null | undefined) {
	const match = image ? IMAGE.exec(image) : null;
	return match ? { repository: match[1]!, digest: match[2]! } : null;
}

/** The agent knows the registry: it pulls from it, pushes to it, and can host it. */
export const knowsRegistry = (n: Pick<NodeRow, 'info'>) => !!n.info?.features?.includes('registry');

/** The node that hosts the registry, if one does. */
export const registryHost = (db: DbOrTx) =>
	db.select().from(node).where(eq(node.registry, true)).get();

/**
 * Picks a node to host the registry once two nodes are in the mesh and none
 * does yet: the one next to the control plane (`local`), as it stays put,
 * else the oldest that isn't a pool's or a spot machine. It's kept from then
 * on; an install admin can move it.
 */
export function ensureRegistryHost(db: DbOrTx, now = Date.now()) {
	if (registryHost(db)) return null;
	const members = meshMembers(db, now);
	if (members.length < 2) return null;
	const rows = db
		.select()
		.from(node)
		.where(
			inArray(
				node.id,
				members.map((m) => m.id)
			)
		)
		.all()
		.filter((n) => knowsRegistry(n) && !n.poolId && !n.spot)
		.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
	const chosen = rows.find((n) => n.name === 'local') ?? rows[0];
	if (!chosen) return null;
	db.update(node).set({ registry: true }).where(eq(node.id, chosen.id)).run();
	notifyNodes();
	return chosen.id;
}

/** Makes `id` the node that hosts the registry. */
export function moveRegistry(db: DbOrTx, id: string) {
	db.update(node).set({ registry: false }).where(ne(node.id, id)).run();
	db.update(node).set({ registry: true }).where(eq(node.id, id)).run();
}

/**
 * What the registry's gate knows a node's password by: its scrypt, salted
 * with the node's ID. Made once per password while the control plane runs.
 */
const hashes = new Map<string, { sealed: string; hash: string }>();
export function registryPasswordHash(nodeId: string, password: string, sealed = password) {
	const known = hashes.get(nodeId);
	if (known?.sealed === sealed) return known.hash;
	const { N, r, p, keyLength } = REGISTRY_SCRYPT;
	const hash = scryptSync(password, nodeId, keyLength, { N, r, p }).toString('hex');
	hashes.set(nodeId, { sealed, hash });
	return hash;
}

/** A node's registry password, made the first time it's asked for. */
export function registryPassword(db: DbOrTx, secrets: Secrets, nodeId: string) {
	const row = db
		.select({ secret: node.registrySecret })
		.from(node)
		.where(eq(node.id, nodeId))
		.get();
	if (row?.secret) return secrets.decrypt(row.secret);
	const password = randomSecret(32);
	db.update(node)
		.set({ registrySecret: secrets.encrypt(password) })
		.where(eq(node.id, nodeId))
		.run();
	// the registry's node lets it in from its next desired state on
	notifyNodes();
	return password;
}

/**
 * The node the registry is reached on from `self`, when it can be: it hosts
 * it, or its mesh forwards the registry's port to the node that does.
 */
export function registryFor(
	db: DbOrTx,
	self: NodeRow,
	mesh: DesiredMesh | null,
	now = Date.now()
): NodeRow | null {
	if (!mesh || !knowsRegistry(self)) return null;
	const host = registryHost(db);
	if (!host || !knowsRegistry(host)) return null;
	if (!meshMembers(db, now).some((m) => m.id === host.id)) return null;
	if (host.id === self.id) return host;
	const forwarded = mesh.forwards.some((f) => f.to === 'remote' && f.port === REGISTRY_PORT);
	return forwarded ? host : null;
}

/** What `self` is told about the registry: how to sign in, and on its host, who else may. */
export function desiredRegistry(
	db: DbOrTx,
	secrets: Secrets,
	self: NodeRow,
	host: NodeRow
): DesiredRegistry {
	return {
		address: REGISTRY_ADDRESS,
		meshPort: REGISTRY_PORT,
		username: self.id,
		password: registryPassword(db, secrets, self.id),
		host: host.id === self.id ? { grants: grants(db, secrets), sweep: sweep(db) } : null
	};
}

/**
 * Every node that knows the registry, by the scrypt of its password. A node
 * may push only the images it's building now, each under its own tag.
 */
function grants(db: DbOrTx, secrets: Secrets) {
	const building = db
		.select({ id: deployment.id, serviceId: deployment.serviceId, nodeId: deployment.nodeId })
		.from(deployment)
		.where(eq(deployment.status, 'building'))
		.all();
	return db
		.select()
		.from(node)
		.orderBy(node.id)
		.all()
		.filter((n) => knowsRegistry(n) && n.registrySecret)
		.map((n) => ({
			username: n.id,
			passwordScrypt: registryPasswordHash(
				n.id,
				secrets.decrypt(n.registrySecret!),
				n.registrySecret!
			),
			push: building
				.filter((d) => d.nodeId === n.id)
				.map((d) => ({ repository: `tramline/${d.serviceId}`, tag: d.id }))
				.sort((a, b) => a.tag.localeCompare(b.tag))
		}));
}

/**
 * A clean-up for today, while nothing is building (so no push is cut
 * short): every image goes but those of deployments still going, and of each
 * service's `REGISTRY_HISTORY` newest deployments in each environment.
 */
function sweep(db: DbOrTx, now = Date.now()): NonNullable<DesiredRegistry['host']>['sweep'] {
	const building = db
		.select({ id: deployment.id })
		.from(deployment)
		.where(eq(deployment.status, 'building'))
		.limit(1)
		.get();
	if (building) return null;
	return { id: new Date(now).toISOString().slice(0, 10), keep: keptImages(db) };
}

const GOING: (typeof deployment.$inferSelect)['status'][] = [
	'queued',
	'building',
	'deploying',
	'active',
	'crashed'
];

/** The images in the registry that deployments may still run. */
export function keptImages(db: DbOrTx) {
	const rows = db
		.select({
			serviceId: deployment.serviceId,
			environmentId: deployment.environmentId,
			status: deployment.status,
			image: deployment.image
		})
		.from(deployment)
		.where(and(like(deployment.image, `${REGISTRY_ADDRESS}/%`)))
		.orderBy(desc(deployment.createdAt), desc(deployment.id))
		.all();
	const seen = new Map<string, number>();
	const keep = new Map<string, { repository: string; digest: string }>();
	for (const row of rows) {
		const key = `${row.serviceId}:${row.environmentId}`;
		const index = seen.get(key) ?? 0;
		seen.set(key, index + 1);
		const image = registryImage(row.image);
		if (!image) continue;
		if (index < REGISTRY_HISTORY || GOING.includes(row.status)) {
			keep.set(`${image.repository} ${image.digest}`, image);
		}
	}
	return [...keep.values()].sort(
		(a, b) => a.repository.localeCompare(b.repository) || a.digest.localeCompare(b.digest)
	);
}
