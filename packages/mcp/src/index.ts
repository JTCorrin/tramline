import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { ApiError, type TramlineClient } from '@tramline/client';
import {
	BACKUP_SCHEDULES,
	BUCKET_KEY_VARIABLES,
	BUCKET_OBJECT_MAX_BYTES,
	BUCKET_VARIABLES,
	type CustomDomain,
	DATABASE_ENGINES,
	EntityId,
	NODE_BUILDS,
	ServiceConfigPatch,
	type ScanResult,
	Template,
	VariableKey
} from '@tramline/contracts';
import { z } from 'zod';

export const SERVER_NAME = 'tramline';

const INSTRUCTIONS = `Tramline deploys services onto your own infrastructure, like Railway.
A project has environments (e.g. production); each has services drawn on a canvas.
Changes are staged first: create services, update config and set variables, then
call get_staged_changes to review and deploy to apply them. Read before you change:
get_service_config shows a service's config and list_variables its variables and the
names other services can reference. Reference another service's variables with
\${{Service.KEY}} (e.g. \${{Postgres.DATABASE_URL}}, \${{api.TRAMLINE_PRIVATE_DOMAIN}}).
Custom domains, redeploy and delete_service act at once rather than being staged.
When you're unsure how something in Tramline works, search_docs before guessing.`;

/** Variables Tramline gives every service, which others can reference too. */
const PROVIDED_VARIABLES = [
	{ key: 'TRAMLINE_PRIVATE_DOMAIN', about: "Its name on the environment's private network" },
	{ key: 'TRAMLINE_SERVICE_ID', about: "The service's id" },
	{ key: 'TRAMLINE_SERVICE_NAME', about: "The service's name" },
	{ key: 'TRAMLINE_ENVIRONMENT_ID', about: "The environment's id" },
	{ key: 'TRAMLINE_ENVIRONMENT_NAME', about: "The environment's name" },
	{ key: 'PORT', about: 'When networking.port is set' },
	{ key: 'TRAMLINE_PUBLIC_DOMAIN', about: 'When it has a public domain' },
	{ key: 'TRAMLINE_VOLUME_MOUNT_PATH', about: 'When it has a volume' }
];

/** What sealed values show as: the API never returns them. */
const SEALED = '[sealed]';

/** A tool's JSON result, as MCP text content. */
const json = (value: unknown) => ({
	content: [{ type: 'text' as const, text: JSON.stringify(value ?? null, null, 2) }]
});

/** API errors become tool errors the model can read and act on. */
async function run(fn: () => Promise<unknown>) {
	try {
		return json(await fn());
	} catch (error) {
		const message =
			error instanceof ApiError
				? `${error.message}${error.issues ? `: ${JSON.stringify(error.issues)}` : ''}`
				: error instanceof Error
					? error.message
					: String(error);
		return { content: [{ type: 'text' as const, text: message }], isError: true };
	}
}

const RepoUrl = z
	.string()
	.trim()
	.max(256)
	.pipe(z.url({ protocol: /^https?$/, message: 'Use an http:// or https:// repository URL' }));

/** The DNS records a custom domain needs from the user. */
function dnsRecords(domain: CustomDomain) {
	const records: { type: string; name: string; value: string }[] = [
		{ type: 'TXT', name: domain.verification.name, value: domain.verification.value }
	];
	if (domain.route === 'direct') {
		records.push({
			type: 'CNAME',
			name: domain.hostname,
			value:
				domain.target ??
				"the service's generated domain, once it has one (deploy it with a public domain)"
		});
	}
	return records;
}

function requireEntityId(value: string | string[] | undefined, label: string): string {
	if (typeof value !== 'string') throw new Error(`Invalid ${label}`);
	const parsed = EntityId.safeParse(value);
	if (!parsed.success) throw new Error(`Invalid ${label}`);
	return parsed.data;
}

/**
 * The Tramline MCP server. Every tool goes through the public API client, so
 * an agent can do exactly what its API token allows and nothing more: a
 * token without the `deploy` scope can only stage changes.
 */
/** A scan without its findings, which can run to hundreds of lines per deployment. */
const scanSummary = ({ findings, ...summary }: ScanResult) => ({
	...summary,
	findings: findings.length
});

export function createTramlineServer(client: TramlineClient, version = '0.1.0') {
	const server = new McpServer({ name: SERVER_NAME, version }, { instructions: INSTRUCTIONS });
	const readOnly = { readOnlyHint: true, openWorldHint: false };

	server.registerTool(
		'list_projects',
		{ description: 'List the projects in the organization.', annotations: readOnly },
		() => run(() => client.projects.getAll())
	);

	server.registerTool(
		'list_nodes',
		{
			description:
				"List the machines services run on: status, capacity, and whether they are cordoned. Pin a service to one with update_service_config's deploy.node. Changing nodes (the other node tools) needs a token with the admin scope; adding or removing them needs a person in Tramline.",
			annotations: readOnly
		},
		() => run(() => client.nodes.getAll())
	);

	server.registerTool(
		'move_services',
		{
			description:
				"Move services from one node to another (see list_nodes). Without services, everything on the node moves. Services without data move with no downtime; those with a volume (databases) are stopped while their data is copied straight between the nodes over the mesh, then start on the target. Afterwards they're pinned to the target. Call it with dryRun first: it says, per service, what's involved and anything in the way (the target's room, GPUs, the mesh). Nodes are the install's, so this needs a token with the admin scope, which only an install admin can create (Settings → API tokens); without one, the person can use the node's Move services action instead.",
			inputSchema: {
				nodeId: EntityId.describe('The node the services run on now'),
				to: EntityId.describe('The node to move them to'),
				services: z
					.array(z.object({ serviceId: EntityId, environmentId: EntityId }))
					.min(1)
					.max(200)
					.optional(),
				dryRun: z.boolean().optional()
			},
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false }
		},
		({ nodeId, ...input }) => run(() => client.nodes.move(nodeId, input))
	);

	server.registerTool(
		'list_moves',
		{
			description:
				'Services moving to or from a node, and those that moved lately: whether each is copying its data (with bytes so far), switching, done or failed (and why). Like move_services, this needs a token with the admin scope, which only an install admin can create (Settings → API tokens).',
			inputSchema: { nodeId: EntityId },
			annotations: readOnly
		},
		({ nodeId }) => run(() => client.nodes.moves(nodeId))
	);

	server.registerTool(
		'restart_node',
		{
			description:
				"Restart the machine behind a node, through the cloud account that created it, as a reset button would: for a node that went offline because it ran out of memory or hung. Its services are down for a minute or two, then come back by themselves; list_nodes shows machineAction until it's back. Nodes are the install's, so this needs a token with the admin scope, which only an install admin can create (Settings → API tokens); without one, the person can use Restart on the Nodes page instead.",
			inputSchema: { nodeId: EntityId },
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
		},
		({ nodeId }) => run(() => client.nodes.restart(nodeId))
	);

	server.registerTool(
		'resize_node',
		{
			description:
				"Move the machine behind a node to another of its region's sizes (offer: the provider's size ID, e.g. e2-standard-4), through the cloud account that created it: for a node that keeps running out of memory, say. The machine is stopped while its size changes, so its services are down for a few minutes, and on Google Cloud or AWS it may come back with a new public IP. Spot, pool and GPU machines, and providers that can't resize, are refused: add a node of the size wanted instead. Nodes are the install's, so this needs a token with the admin scope, which only an install admin can create (Settings → API tokens); without one, the person can use Change size on the Nodes page instead.",
			inputSchema: { nodeId: EntityId, offer: z.string().min(1).max(128) },
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
		},
		({ nodeId, offer }) => run(() => client.nodes.resize(nodeId, { offer }))
	);

	server.registerTool(
		'list_node_sizes',
		{
			description:
				"The sizes the machine behind a node could move to with resize_node, priced, each with why not (refused) when it can't: its size now, then the region's others. Also whether its public IP may change and whether its disk grows for good. For nodes a cloud account created. Like resize_node, this needs a token with the admin scope, which only an install admin can create (Settings → API tokens).",
			inputSchema: { nodeId: EntityId },
			annotations: readOnly
		},
		({ nodeId }) => run(() => client.nodes.sizes(nodeId))
	);

	server.registerTool(
		'update_node',
		{
			description:
				"Change how a node is used. cordoned: true stops new work landing on it (what runs there stays; drain_node moves it off). builds: 'only' makes it a build machine that builds images and runs nothing else, 'never' leaves building to other nodes, 'any' does both (a pool's nodes take their pool's setting). Nodes are the install's, so this needs a token with the admin scope, which only an install admin can create (Settings → API tokens); without one, the person can change these on the Nodes page instead.",
			inputSchema: {
				nodeId: EntityId,
				cordoned: z.boolean().optional(),
				builds: z.enum(NODE_BUILDS).optional()
			},
			annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false }
		},
		({ nodeId, ...input }) => run(() => client.nodes.update(nodeId, input))
	);

	server.registerTool(
		'drain_node',
		{
			description:
				"Empty a node, say before removing it or working on its machine: it's cordoned, and its services without data are redeployed on other nodes with no downtime. Services with data (a volume) or pinned to it stay, unless moveTo names a node for them: then they move there as with move_services, down while their data is copied. Says what moved and what stayed. Ask the user first. Nodes are the install's, so this needs a token with the admin scope, which only an install admin can create (Settings → API tokens); without one, the person can use Drain on the Nodes page instead.",
			inputSchema: {
				nodeId: EntityId,
				moveTo: EntityId.optional().describe('A node for the services with data or pinned here')
			},
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false }
		},
		({ nodeId, moveTo }) => run(() => client.nodes.drain(nodeId, moveTo ? { moveTo } : undefined))
	);

	server.registerTool(
		'list_environments',
		{
			description:
				"List a project's environments (each has its own services' config and variables).",
			inputSchema: { projectId: EntityId },
			annotations: readOnly
		},
		({ projectId }) => run(() => client.environments.getAll({ projectId }))
	);

	server.registerTool(
		'create_environment',
		{
			description:
				'Create an environment with every service. copyFrom duplicates an environment, variables included (databases get new credentials).',
			inputSchema: {
				projectId: EntityId,
				name: z.string().trim().min(1).max(32),
				copyFrom: EntityId.optional().describe('An environment id to duplicate')
			}
		},
		(input) => run(() => client.environments.create(input))
	);

	server.registerTool(
		'get_canvas',
		{
			description:
				"An environment's services (status, source, URL, staged changes) and the references between them.",
			inputSchema: { environmentId: EntityId },
			annotations: readOnly
		},
		({ environmentId }) => run(() => client.environments.canvas(environmentId))
	);

	server.registerTool(
		'create_service',
		{
			description:
				"Add a service to a project (in every environment, staged until deployed): a Docker image, a Git repository, a database (postgres, mysql, redis, mongo) with generated credentials and a volume, or a bucket: S3-compatible object storage, self-hosted on a node (Garage), one per environment. Services get a bucket's S3_ENDPOINT, S3_BUCKET, S3_REGION and their own S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY by referencing them with set_variables, e.g. S3_BUCKET=${{Bucket.S3_BUCKET}}. Putting a bucket on a cloud account's object storage (AWS, Google Cloud…) needs an install admin signed in to Tramline, so API tokens make self-hosted ones.",
			inputSchema: {
				projectId: EntityId,
				kind: z.enum(['image', 'repo', 'database', 'bucket']),
				name: z.string().trim().max(48).optional(),
				image: z
					.string()
					.trim()
					.max(512)
					.optional()
					.describe('For kind image, e.g. traefik/whoami'),
				repo: RepoUrl.optional().describe('For kind repo, an https Git URL'),
				branch: z.string().trim().max(255).optional().describe('For kind repo (default main)'),
				rootDirectory: z.string().trim().max(500).optional().describe('For kind repo (default /)'),
				engine: z.enum(DATABASE_ENGINES).optional().describe('For kind database')
			}
		},
		(input) =>
			run(() =>
				client.services.create({
					projectId: input.projectId,
					kind: input.kind,
					name: input.name,
					engine: input.engine,
					source:
						input.kind === 'image' && input.image
							? { type: 'image', image: input.image }
							: input.kind === 'repo' && input.repo
								? {
										type: 'repo',
										repo: input.repo,
										branch: input.branch ?? 'main',
										rootDirectory: input.rootDirectory ?? '/'
									}
								: undefined
				})
			)
	);

	server.registerTool(
		'search_docs',
		{
			description:
				"Search Tramline's own documentation, for the version that's running: how a feature works, what a setting does, how to set something up. Returns the matching parts of pages; read_docs gives a whole page.",
			inputSchema: { query: z.string().trim().min(1).max(200) },
			annotations: readOnly
		},
		({ query }) => run(() => client.docs.search(query))
	);

	server.registerTool(
		'read_docs',
		{
			description:
				"Read a page of Tramline's documentation as Markdown, by its slug from search_docs (e.g. backups, adapters/hetzner). Without a slug, lists every page.",
			inputSchema: {
				slug: z
					.string()
					.regex(/^[a-z0-9-]+(\/[a-z0-9-]+)*$/)
					.optional()
			},
			annotations: readOnly
		},
		({ slug }) => run(async () => (slug ? client.docs.get(slug) : client.docs.list()))
	);

	server.registerTool(
		'list_templates',
		{
			description:
				"Tramline's template gallery, then the organization's own templates (source: organization): whole stacks (e.g. Supabase, n8n) with their services, the questions they ask, and what they reserve.",
			annotations: readOnly
		},
		() => run(() => client.templates.list())
	);

	server.registerTool(
		'add_template',
		{
			description:
				"Add a template's services to a project, wired up, with generated secrets (sealed, new in each environment). Staged until deployed, unless deploy names an environment to deploy it in now (needs the deploy scope; it also deploys that environment's other staged changes).",
			inputSchema: {
				projectId: EntityId,
				template: Template.shape.id.describe('A template id from list_templates'),
				answers: z
					.record(z.string().max(128), z.string().max(500))
					.optional()
					.describe("Answers to the template's questions, by key"),
				deploy: EntityId.optional().describe('An environment id to deploy it in now')
			},
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false }
		},
		(input) =>
			run(() =>
				client.templates.install(input.projectId, {
					template: input.template,
					answers: input.answers ?? {},
					deploy: input.deploy ?? null
				})
			)
	);

	server.registerTool(
		'save_environment_as_template',
		{
			description:
				"Save an environment as one of the organization's templates, so its stack can be added to other projects with add_template. Images are pinned to the digests they last ran; sealed variables become secrets generated on install, and shared variables questions. Services built from a repository, or never deployed, are left out (the result lists them). Saving over a template of the same id replaces it. With save: false, only shows what it would be.",
			inputSchema: {
				environmentId: EntityId,
				id: Template.shape.id.describe('Its id: lowercase letters, numbers and dashes'),
				name: z.string().min(1).max(60),
				tagline: z.string().min(1).max(120).describe('One line for the gallery'),
				description: z.string().max(2000).optional(),
				save: z.boolean().optional().describe('Defaults to true')
			},
			annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false }
		},
		(input) =>
			run(() =>
				client.templates.export(input.environmentId, {
					id: input.id,
					name: input.name,
					tagline: input.tagline,
					description: input.description ?? '',
					save: input.save ?? true
				})
			)
	);

	server.registerTool(
		'get_service_config',
		{
			description:
				"A service's full config in one environment: source, build, deploy (start command, args, pre-deploy command, replicas, memory, files written into the container…), networking and volume. applied is what the last deploy used (null if never deployed), effective what the next deploy will use, and staged whether they differ. Read it before update_service_config.",
			inputSchema: { serviceId: EntityId, environmentId: EntityId },
			annotations: readOnly
		},
		({ serviceId, environmentId }) => run(() => client.services.config(serviceId, environmentId))
	);

	server.registerTool(
		'update_service_config',
		{
			description:
				"Stage a change to a service's config in one environment: source, build (builder, buildCommand, scan, watchPaths), deploy (startCommand or args, preDeployCommand, replicas, healthcheckPath, restartPolicy, cronSchedule, memoryMb, files, dependsOn…), networking (port, privatePort: true when only other services use it, publicDomain, tcpProxy, publicPorts: TCP ports open to the internet on the machine in deploy.node, for install admins) or volume (mountPath). Sections merge; a list such as files replaces the old one, so read get_service_config first.",
			inputSchema: {
				serviceId: EntityId,
				environmentId: EntityId,
				patch: ServiceConfigPatch
			}
		},
		({ serviceId, environmentId, patch }) =>
			run(() => client.services.stageConfig(serviceId, environmentId, patch))
	);

	server.registerTool(
		'list_variables',
		{
			description: `A service's variables in an environment (or the environment's shared variables when serviceId is omitted), with what changes are staged. Sealed values are write-only and show as "${SEALED}". For a service, also the variables Tramline provides it, which other services can reference too, and how to reference them.`,
			inputSchema: { environmentId: EntityId, serviceId: EntityId.optional() },
			annotations: readOnly
		},
		({ environmentId, serviceId }) =>
			run(async () => {
				const [variables, service] = await Promise.all([
					client.variables.getAll(serviceId ? { environmentId, serviceId } : { environmentId }),
					serviceId ? client.services.get(serviceId) : null
				]);
				const scope = service ? service.name : 'shared';
				return {
					...(service ? { service: service.name } : { shared: true }),
					referenceAs: `\${{${scope}.KEY}}`,
					variables: variables.map((v) => ({
						key: v.key,
						value: v.sealed ? SEALED : v.value,
						sealed: v.sealed,
						staged: v.staged
					})),
					...(service ? { provided: PROVIDED_VARIABLES } : {}),
					...(service?.kind === 'bucket'
						? {
								bucket: `Other services reference ${BUCKET_VARIABLES.join(', ')}, and ${BUCKET_KEY_VARIABLES.join(' and ')} (a key of their own, made when they deploy, sealed), e.g. \${{${service.name}.S3_BUCKET}}. get_bucket says where it is and who has keys.`
							}
						: {})
				};
			})
	);

	server.registerTool(
		'set_variables',
		{
			description:
				"Stage variables for a service (or the environment's shared variables when serviceId is omitted). Values may reference ${{Service.KEY}}.",
			inputSchema: {
				environmentId: EntityId,
				serviceId: EntityId.optional(),
				set: z.record(VariableKey, z.string().max(32_768)).optional(),
				unset: z.array(VariableKey).max(200).optional()
			}
		},
		(input) =>
			run(() =>
				client.variables.stage({
					environmentId: input.environmentId,
					serviceId: input.serviceId ?? null,
					set: input.set ?? {},
					unset: input.unset ?? []
				})
			)
	);

	server.registerTool(
		'get_staged_changes',
		{
			description: 'The changes in an environment that the next deploy will apply.',
			inputSchema: { environmentId: EntityId },
			annotations: readOnly
		},
		({ environmentId }) => run(() => client.environments.changes(environmentId))
	);

	server.registerTool(
		'deploy',
		{
			description:
				"Apply an environment's staged changes and deploy the affected services. Needs a token with the deploy scope.",
			inputSchema: { environmentId: EntityId },
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false }
		},
		({ environmentId }) => run(() => client.environments.deploy(environmentId))
	);

	server.registerTool(
		'discard_changes',
		{
			description:
				"Throw away an environment's staged changes (services never deployed are removed).",
			inputSchema: { environmentId: EntityId },
			annotations: { destructiveHint: true, openWorldHint: false }
		},
		({ environmentId }) => run(() => client.environments.discard(environmentId))
	);

	server.registerTool(
		'redeploy',
		{
			description:
				"Deploy a copy of a deployment, without staging anything: a restart when it's the service's latest deployment, a rollback when it's older. Give deploymentId, or serviceId and environmentId to restart the latest. A repository service runs the image it built; rebuild: true builds the same commit again, for builds that use variables (applying a variables-only change reuses the image too, unless a changed variable is one like NEXT_PUBLIC_…). Needs a token with the deploy scope.",
			inputSchema: {
				deploymentId: EntityId.optional(),
				serviceId: EntityId.optional(),
				environmentId: EntityId.optional(),
				rebuild: z.boolean().optional()
			},
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false }
		},
		({ deploymentId, serviceId, environmentId, rebuild }) =>
			run(async () => {
				let id = deploymentId;
				if (!id) {
					if (!serviceId || !environmentId) {
						throw new Error('Give deploymentId, or serviceId and environmentId');
					}
					const [latest] = await client.deployments.getAll({ serviceId, environmentId });
					if (!latest) {
						throw new Error('That service has never been deployed in this environment; use deploy');
					}
					id = latest.id;
				}
				return client.deployments.redeploy(id, rebuild ? { rebuild } : {});
			})
	);

	server.registerTool(
		'get_bucket',
		{
			description:
				"A bucket service's bucket in an environment: whether it's made yet, its name, endpoint and region, where it lives (self-hosted Garage or a cloud account), whether keys are per service or shared, which services have keys, how many objects and bytes it holds, and (on a cloud account) what it costs a month at the provider's prices. Keys themselves are never shown.",
			inputSchema: { serviceId: EntityId, environmentId: EntityId },
			annotations: readOnly
		},
		({ serviceId, environmentId }) => run(() => client.services.bucket(serviceId, environmentId))
	);

	server.registerTool(
		'list_bucket_objects',
		{
			description:
				"One page of a folder in a bucket service's bucket: the folders one level down (each ending in /) and the objects, with size and when each last changed. prefix is a folder (ending in /), empty for the top; pass next back as token for the next page. waiting, when set, says why it can't be listed yet (e.g. not deployed in that environment).",
			inputSchema: {
				serviceId: EntityId,
				environmentId: EntityId,
				prefix: z.string().max(1024).optional(),
				token: z.string().max(4096).optional()
			},
			annotations: readOnly
		},
		({ serviceId, environmentId, prefix, token }) =>
			run(() => client.services.objects(serviceId, environmentId, { prefix, token }))
	);

	server.registerTool(
		'upload_bucket_object',
		{
			description: `Put an object of up to ${BUCKET_OBJECT_MAX_BYTES / 1024 / 1024} MiB in a bucket service's bucket at key (e.g. config/site.json), from text or from base64 for binary content. It's written at once, not staged, and replaces an object already at that key. Use an S3 client with the bucket's keys for bigger ones. Needs a token with the deploy scope.`,
			inputSchema: {
				serviceId: EntityId,
				environmentId: EntityId,
				key: z.string().min(1).max(1024),
				text: z.string().optional().describe('The content, as UTF-8 text'),
				base64: z.string().optional().describe('The content, base64-encoded'),
				contentType: z.string().max(255).optional().describe('Defaults to text/plain for text')
			},
			annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false }
		},
		({ serviceId, environmentId, key, text, base64, contentType }) =>
			run(async () => {
				if ((text === undefined) === (base64 === undefined)) {
					throw new Error('Give the content as either text or base64');
				}
				const body =
					text !== undefined
						? new TextEncoder().encode(text)
						: new Uint8Array(Buffer.from(base64!, 'base64'));
				const type =
					contentType ??
					(text !== undefined ? 'text/plain; charset=utf-8' : 'application/octet-stream');
				await client.services.uploadObject(serviceId, environmentId, key, body, type);
				return { key, bytes: body.length };
			})
	);

	server.registerTool(
		'delete_bucket_objects',
		{
			description:
				"Delete objects from a bucket service's bucket by key, up to 100 at a time (see list_bucket_objects). At once and for good: ask the user first. Needs a token with the deploy scope.",
			inputSchema: {
				serviceId: EntityId,
				environmentId: EntityId,
				keys: z.array(z.string().min(1).max(1024)).min(1).max(100)
			},
			annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false }
		},
		({ serviceId, environmentId, keys }) =>
			run(async () => {
				await client.services.deleteObjects(serviceId, { environmentId, keys });
				return { deleted: keys.length };
			})
	);

	server.registerTool(
		'list_backups',
		{
			description:
				"A service's volumes in an environment and their backups, newest first: each volume's schedule (off, daily, weekly), how many scheduled backups it keeps, what a backup holds (a native postgres, mysql or mongo dump, or an archive of the volume), and a warning when backups would be lost with the node. Each backup has its status, size, any error, its latest restore drill (verify_backup) and latest restore. Services without a volume have none.",
			inputSchema: {
				serviceId: EntityId,
				environmentId: EntityId,
				limit: z
					.number()
					.int()
					.min(1)
					.max(100)
					.optional()
					.describe('Backups per volume, newest first (default 10)')
			},
			annotations: readOnly
		},
		({ serviceId, environmentId, limit }) =>
			run(async () => {
				const volumes = await client.backups.volumes({ serviceId, environmentId });
				return Promise.all(
					volumes.map(async (volume) => {
						const backups = await client.backups.getAll({ volumeId: volume.id });
						return {
							...volume,
							backups: backups.slice(0, limit ?? 10),
							totalBackups: backups.length
						};
					})
				);
			})
	);

	server.registerTool(
		'back_up_now',
		{
			description:
				"Back up a volume now (volumeId from list_backups), to the organization's backup storage. It runs on the node holding the volume, with no downtime; call list_backups to see it finish. Refused when backup storage isn't set up (a person does that in Settings), the service hasn't been deployed, or a backup or restore of the volume is already running.",
			inputSchema: { volumeId: EntityId },
			annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
		},
		({ volumeId }) => run(() => client.backups.create(volumeId))
	);

	server.registerTool(
		'verify_backup',
		{
			description:
				"Run a restore drill on a finished backup, without touching the service: it must decrypt and decompress completely, and a Postgres dump is loaded into a throwaway database whose databases and tables are counted. list_backups shows the drill's result on the backup. Use it to check a backup before restoring it.",
			inputSchema: { backupId: EntityId },
			annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
		},
		({ backupId }) => run(() => client.backups.verify(backupId))
	);

	server.registerTool(
		'set_backup_schedule',
		{
			description:
				'Change how a volume (volumeId from list_backups) is backed up: schedule off, daily or weekly, and retention, how many scheduled backups to keep (older ones are deleted from storage). Applies at once, without a deploy.',
			inputSchema: {
				volumeId: EntityId,
				schedule: z.enum(BACKUP_SCHEDULES).optional(),
				retention: z.number().int().min(1).max(90).optional()
			},
			annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false }
		},
		({ volumeId, schedule, retention }) =>
			run(async () => {
				if (schedule === undefined && retention === undefined) {
					throw new Error('Give a schedule, a retention, or both');
				}
				return client.backups.updateVolume(volumeId, {
					...(schedule !== undefined ? { backupSchedule: schedule } : {}),
					...(retention !== undefined ? { backupRetention: retention } : {})
				});
			})
	);

	server.registerTool(
		'restore_backup',
		{
			description:
				"Restore a backup (from list_backups) into its service's volume, replacing the data there; what's been written since the backup is lost, and it can't be undone. A database dump loads into the running database (connected apps are cut off while it does); any other volume is replaced while the service's containers are held stopped, then they start again. Ask the user first, naming the service and the backup's time, then set confirm to the service's name. Consider back_up_now first, so today's data can be got back, and verify_backup to check the backup. list_backups shows how the restore went. Needs a token with the deploy scope.",
			inputSchema: {
				serviceId: EntityId,
				environmentId: EntityId,
				backupId: EntityId,
				confirm: z
					.string()
					.max(48)
					.describe("The service's name, once the user has agreed to replace its data")
			},
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
		},
		({ serviceId, environmentId, backupId, confirm }) =>
			run(async () => {
				const service = await client.services.get(serviceId);
				if (confirm !== service.name) {
					throw new Error(
						`Restoring replaces ${service.name}'s data. Once the user has agreed, set confirm to its name.`
					);
				}
				// the backup must be this service's in this environment, so confirm names what's replaced
				const volumes = await client.backups.volumes({ serviceId, environmentId });
				const owned = await Promise.all(
					volumes.map(async (volume) =>
						(await client.backups.getAll({ volumeId: volume.id })).some((b) => b.id === backupId)
					)
				);
				if (!owned.includes(true)) {
					throw new Error(
						`That backup isn't one of ${service.name}'s in this environment; list_backups shows them`
					);
				}
				return client.backups.restore(backupId);
			})
	);

	server.registerTool(
		'delete_service',
		{
			description:
				"Delete a service from its project at once, in every environment: its containers stop and its volumes, data, domains and deployments go with it. It isn't staged and can't be undone; to remove a service from one environment's plans instead, use discard_changes before it's deployed. Ask the user first. A bucket that still holds objects is deleted only with confirm set to its name, after the user has agreed to lose them. Needs a token with the deploy scope.",
			inputSchema: {
				serviceId: EntityId,
				confirm: z
					.string()
					.max(48)
					.optional()
					.describe("A bucket's name, to delete it with its objects")
			},
			annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false }
		},
		({ serviceId, confirm }) =>
			run(async () => {
				await client.services.remove(serviceId, confirm ? { confirm } : {});
				return { deleted: serviceId };
			})
	);

	server.registerTool(
		'list_domains',
		{
			description:
				"A service's custom domains in an environment: whether each is verified, and the DNS records it needs.",
			inputSchema: { serviceId: EntityId, environmentId: EntityId },
			annotations: readOnly
		},
		(query) => run(() => client.domains.getAll(query))
	);

	server.registerTool(
		'add_domain',
		{
			description:
				"Add a custom domain (e.g. app.example.com) to a service in an environment. It applies at once, not on deploy, but serves no traffic until a TXT record proves it's the user's: the result lists the DNS records to create; then call verify_domain. route tunnel serves it through the install's Cloudflare tunnel, which creates the CNAME itself, but only an install admin signed in to Tramline can choose it: API tokens are refused, since the tunnel is the install's, not one organization's. Use route direct, or ask an install admin to add it on the service's Networking settings.",
			inputSchema: {
				serviceId: EntityId,
				environmentId: EntityId,
				hostname: z.string().trim().min(1).max(253),
				route: z.enum(['direct', 'tunnel']).optional()
			},
			annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
		},
		(input) =>
			run(async () => {
				const domain = await client.domains.create(input);
				return {
					domain,
					dnsRecords: dnsRecords(domain),
					next: 'Create these records, then call verify_domain.'
				};
			})
	);

	server.registerTool(
		'verify_domain',
		{
			description:
				"Check a custom domain's DNS now. Once its TXT record is found it's verified and starts serving; otherwise the result says why not.",
			inputSchema: { domainId: EntityId },
			annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true }
		},
		({ domainId }) => run(() => client.domains.verify(domainId))
	);

	server.registerTool(
		'remove_domain',
		{
			description:
				'Remove a custom domain from its service at once: it stops serving. Needs a token with the deploy scope.',
			inputSchema: { domainId: EntityId },
			annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false }
		},
		({ domainId }) =>
			run(async () => {
				await client.domains.remove(domainId);
				return { removed: domainId };
			})
	);

	server.registerTool(
		'list_deployments',
		{
			description:
				"A service's deployments in an environment, newest first, with status and message. Each vulnerability scan is summarised (outcome and counts per severity); get_deployment has its findings.",
			inputSchema: { serviceId: EntityId, environmentId: EntityId },
			annotations: readOnly
		},
		(query) =>
			run(async () =>
				(await client.deployments.getAll(query)).map((d) => ({
					...d,
					scan: d.scan && scanSummary(d.scan)
				}))
			)
	);

	server.registerTool(
		'get_deployment',
		{
			description:
				'One deployment in full: its status, commit, image, and its vulnerability scan with the most severe findings (package, version, fixed version).',
			inputSchema: { deploymentId: EntityId },
			annotations: readOnly
		},
		({ deploymentId }) => run(() => client.deployments.get(deploymentId))
	);

	server.registerTool(
		'get_deployment_logs',
		{
			description:
				"The last lines of a deployment's log: build output, system events and the app's output.",
			inputSchema: {
				deploymentId: EntityId,
				tail: z.number().int().min(1).max(1000).optional()
			},
			annotations: readOnly
		},
		({ deploymentId, tail }) =>
			run(async () =>
				(await client.deployments.logs(deploymentId, tail ?? 200)).map(
					(l) => `${l.ts} [${l.stream}] ${l.line}`
				)
			)
	);

	server.registerResource(
		'canvas',
		new ResourceTemplate('tramline://environment/{environmentId}/canvas', { list: undefined }),
		{ description: "An environment's services and references", mimeType: 'application/json' },
		async (uri, { environmentId }) => {
			const id = requireEntityId(environmentId, 'environmentId');
			return {
				contents: [
					{
						uri: uri.href,
						mimeType: 'application/json',
						text: JSON.stringify(await client.environments.canvas(id), null, 2)
					}
				]
			};
		}
	);

	server.registerResource(
		'deployment-logs',
		new ResourceTemplate('tramline://deployment/{deploymentId}/logs', { list: undefined }),
		{ description: "A deployment's last 200 log lines", mimeType: 'text/plain' },
		async (uri, { deploymentId }) => {
			const id = requireEntityId(deploymentId, 'deploymentId');
			return {
				contents: [
					{
						uri: uri.href,
						mimeType: 'text/plain',
						text: (await client.deployments.logs(id))
							.map((l) => `${l.ts} [${l.stream}] ${l.line}`)
							.join('\n')
					}
				]
			};
		}
	);

	server.registerPrompt(
		'deploy_repo_with_postgres',
		{
			description: 'Deploy a Git repository with a Postgres database wired to it.',
			argsSchema: { projectId: EntityId, repo: RepoUrl }
		},
		({ projectId, repo }) => ({
			messages: [
				{
					role: 'user',
					content: {
						type: 'text',
						text: `In Tramline project ${projectId}: add a Postgres database and a service built from ${repo}. Set the app's DATABASE_URL to \${{Postgres.DATABASE_URL}}, give it a port and a public domain, review the staged changes, deploy, and check the deployment logs until it is live.`
					}
				}
			]
		})
	);

	return server;
}

/**
 * Answers one Streamable HTTP request statelessly: a fresh server per
 * request, acting with `client` (which carries the caller's token).
 */
export async function handleHttpRequest(request: Request, client: TramlineClient) {
	// Stateless: there's no stream for server-sent messages (GET) and no session
	// to end (DELETE). The spec has a server without them answer 405; a GET
	// answered with an empty event stream makes clients reconnect and give up.
	if (request.method !== 'POST') {
		return Response.json(
			{
				jsonrpc: '2.0',
				error: {
					code: -32000,
					message: `${request.method} isn't supported: this server is stateless, so send requests with POST`
				},
				id: null
			},
			{ status: 405, headers: { allow: 'POST' } }
		);
	}
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true
	});
	const server = createTramlineServer(client);
	await server.connect(transport);
	try {
		return await transport.handleRequest(request);
	} finally {
		await transport.close().catch(() => {});
		await server.close().catch(() => {});
	}
}
