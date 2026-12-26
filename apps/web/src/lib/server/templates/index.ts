import {
	DEFAULT_SERVICE_CONFIG,
	ExportTemplate as ExportSchema,
	Hostname,
	InstallTemplate as InstallSchema,
	mergeConfig,
	parseReferences,
	Template as TemplateSchema,
	type ExportedTemplate,
	type ExportTemplate,
	type GeneratedValue,
	type InstallTemplate,
	type InstalledTemplate,
	type Template,
	type TemplateInput,
	type TemplateSummary
} from '@tramline/contracts';
import { eq } from 'drizzle-orm';
import { createHmac, randomInt } from 'node:crypto';
import { AppError, notFound } from '../api/errors';
import { environment, node, sealedVariable, service, serviceInstance } from '../db/schema';
import { requireEnvironment, requireProject } from '../domain/access';
import { requireInstallAdmin } from '../domain/admins';
import * as changes from '../domain/changes';
import type { Ctx } from '../domain/context';
import { addUnchecked } from '../domain/domains';
import { sealsChanged } from '../nodes/seals';
import { diffConfig, saveStaged, scopeOf } from '../domain/staging';
import { publish } from '../events';
import { newId } from '../ids';
import { replicaRequest } from '../nodes/placement';
import { convex } from './convex';
import { issueConvexAdminKey } from './convex-key';
import { forgejo } from './forgejo';
import { mail } from './mail';
import { n8n } from './n8n';
import { supabase } from './supabase';
import * as own from './organization';
import { uptimeKuma } from './uptime-kuma';

/** Tramline's gallery, in the order it's shown. Each one is checked when Tramline starts. */
export const TEMPLATES: Template[] = [supabase, convex, n8n, forgejo, mail, uptimeKuma].map(
	(t: TemplateInput) => TemplateSchema.parse(t)
);

const GALLERY_IDS = new Set(TEMPLATES.map((t) => t.id));

/** A gallery template, or one of the organization's own. */
function requireTemplate(ctx: Ctx, id: string) {
	const template = TEMPLATES.find((t) => t.id === id) ?? own.findOwn(ctx, id);
	if (!template) throw notFound('Template');
	return template;
}

export function summary(
	template: Template,
	source: TemplateSummary['source'] = 'gallery'
): TemplateSummary {
	const config = (s: Template['services'][number]) => mergeConfig(DEFAULT_SERVICE_CONFIG, s.config);
	const requests = template.services
		.filter((s) => !s.front)
		.map((s) => replicaRequest(config(s)))
		.reduce((sum, r) => ({ memoryMb: sum.memoryMb + r.memoryMb, cpus: sum.cpus + r.cpus }), {
			memoryMb: 0,
			cpus: 0
		});
	return {
		id: template.id,
		source,
		version: template.version,
		name: template.name,
		tagline: template.tagline,
		description: template.description,
		icon: template.icon,
		tags: template.tags,
		docsUrl: template.docsUrl ?? null,
		questions: template.questions,
		services: template.services.map((s) => ({
			key: s.key,
			name: s.name,
			icon: s.database ?? s.icon ?? null,
			image: s.image,
			publicDomain: !!config(s).networking.publicDomain,
			volume: !!config(s).volume.mountPath,
			publicPorts: (config(s).networking.publicPorts ?? []).map((p) => p.port),
			front: s.front
		})),
		requests: {
			memoryMb: requests.memoryMb,
			cpus: Math.round(requests.cpus * 100) / 100,
			diskGb: template.diskGb ?? null
		},
		notes: template.notes
	};
}

/** Tramline's gallery, then the organization's own templates. */
export function list(ctx: Ctx): TemplateSummary[] {
	return [
		...TEMPLATES.map((t) => summary(t)),
		...own.listOwn(ctx).map((t) => summary(t, 'organization'))
	];
}

export function get(ctx: Ctx, id: string): TemplateSummary {
	const gallery = TEMPLATES.find((t) => t.id === id);
	return gallery ? summary(gallery) : summary(requireTemplate(ctx, id), 'organization');
}

/** The whole template (its `tramline.json`): the organization's own only, as the gallery's are in the source. */
export function getOwn(ctx: Ctx, id: string): Template {
	const template = own.findOwn(ctx, id);
	if (!template) throw notFound('Template');
	return template;
}

/** Saves a template for the organization; see `own.save`. */
export function saveOwn(ctx: Ctx, input: TemplateInput): TemplateSummary {
	return summary(own.save(ctx, input, GALLERY_IDS), 'organization');
}

export const removeOwn = own.remove;

/** An environment as a template (see `own.exportEnvironment`), saved too when asked. */
export function exportEnvironment(
	ctx: Ctx,
	environmentId: string,
	input: ExportTemplate
): ExportedTemplate {
	const exported = own.exportEnvironment(ctx, environmentId, input);
	if (!ExportSchema.parse(input).save) return exported;
	const saved = own.save(ctx, exported.template, GALLERY_IDS);
	return { ...exported, template: saved, saved: { version: saved.version } };
}

const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const HEX = '0123456789abcdef';

/** Letters and digits (default) or lowercase hex, safe in URLs, connection strings and config files. */
export function generateSecret(length: number, encoding: 'alphanumeric' | 'hex' = 'alphanumeric') {
	const alphabet = encoding === 'hex' ? HEX : ALPHANUMERIC;
	let out = '';
	for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
	return out;
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/** An HS256 JWT with `claims`, issued now and valid for `years`. */
export function signJwt(
	secret: string,
	claims: Record<string, string | number | boolean>,
	years: number,
	now = new Date()
) {
	const iat = Math.floor(now.getTime() / 1000);
	const exp = iat + Math.round(years * 365.25 * 24 * 3600);
	const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
	const payload = base64url(JSON.stringify({ ...claims, iat, exp }));
	const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
	return `${header}.${payload}.${signature}`;
}

const REFERENCE = /\$\{\{\s*([A-Za-z0-9_-]+)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * Rewrites a template's text for one install: `${{ answers.KEY }}` becomes
 * the answer, and `${{ key.VAR }}` names the service by the name it got.
 */
function rewrite(text: string, names: Map<string, string>, answers: Record<string, string>) {
	return text.replace(REFERENCE, (whole, namespace: string, key: string) => {
		if (namespace === 'answers') return answers[key] ?? '';
		const name = names.get(namespace);
		return name ? `\${{ ${name}.${key} }}` : whole;
	});
}

/** The template as it's installed: what's only for ports that open on another machine is in it, or not. */
function laidOut(template: Template, forwarded: boolean): Template {
	if (!forwarded) return { ...template, services: template.services.filter((s) => !s.front) };
	return {
		...template,
		services: template.services.map((s) => ({
			...s,
			config: {
				...s.config,
				networking: { ...s.config.networking, ...s.forwarded?.networking }
			},
			variables: { ...s.variables, ...s.forwarded?.variables }
		}))
	};
}

/** Each service's variables for one environment: generated values made, the rest as written. */
function variablesFor(
	template: Template,
	names: Map<string, string>,
	answers: Record<string, string>,
	now: Date
) {
	return new Map(
		template.services.map((s) => {
			const values: Record<string, string> = {};
			const generated = Object.entries(s.variables).filter(
				(entry): entry is [string, GeneratedValue] => typeof entry[1] !== 'string'
			);
			// secrets and string variables first: JWTs and Convex admin keys derive from them
			for (const [key, value] of generated) {
				if (value.generate === 'secret') values[key] = generateSecret(value.length, value.encoding);
			}
			for (const [key, value] of Object.entries(s.variables)) {
				if (typeof value === 'string') values[key] = rewrite(value, names, answers);
			}
			for (const [key, value] of generated) {
				if (value.generate === 'jwt') {
					const secret = values[value.secret];
					if (!secret) {
						throw new AppError(
							'validation_failed',
							`${template.name}: ${s.key}.${key} is signed with ${value.secret}, which isn't a generated secret of ${s.key}`
						);
					}
					values[key] = signJwt(secret, value.claims, value.years, now);
				} else if (value.generate === 'convex-admin-key') {
					const secret = values[value.secret];
					const instanceName = values[value.instanceName];
					if (!secret || !instanceName) {
						throw new AppError(
							'validation_failed',
							`${template.name}: ${s.key}.${key} requires ${value.secret} and ${value.instanceName} on ${s.key}`
						);
					}
					try {
						values[key] = issueConvexAdminKey(instanceName, secret, now);
					} catch (error) {
						throw new AppError(
							'validation_failed',
							error instanceof Error ? error.message : 'Invalid Convex admin key parameters'
						);
					}
				}
			}
			return [s.key, values] as const;
		})
	);
}

/** Variables that start out sealed: generated secrets (unless they say not) and secret answers. */
function sealedKeysOf(template: Template) {
	const secretAnswers = new Set(template.questions.filter((q) => q.secret).map((q) => q.key));
	return new Map(
		template.services.map((s) => [
			s.key,
			Object.entries(s.variables)
				.filter(([, value]) =>
					typeof value === 'string'
						? parseReferences(value).some(
								(ref) => ref.namespace === 'answers' && secretAnswers.has(ref.key)
							)
						: value.sealed
				)
				.map(([key]) => key)
		])
	);
}

function answersFor(template: Template, given: Record<string, string>) {
	const answers: Record<string, string> = {};
	for (const q of template.questions) {
		const value = (given[q.key] ?? '').trim() || q.default || '';
		if (q.required && !value) {
			throw new AppError('validation_failed', `${q.label} is required`);
		}
		// an answer is used as written; it can't smuggle in a reference
		if (value.includes('${{')) {
			throw new AppError('validation_failed', `${q.label} can't contain \${{`);
		}
		answers[q.key] = value;
	}
	return answers;
}

/** The domain given as an answer, as a hostname. */
function domainAnswer(template: Template, question: string, answers: Record<string, string>) {
	const host = Hostname.safeParse(answers[question]);
	if (host.success) return host.data;
	const label = template.questions.find((q) => q.key === question)?.label ?? question;
	throw new AppError('validation_failed', `${label}: ${host.error.issues[0]!.message}`);
}

/**
 * Adds a template's services to a project, staged in every environment like
 * any new service: each environment gets its own generated secrets, sealed.
 * With `deploy`, that environment's changes are deployed straight away.
 */
export function install(ctx: Ctx, projectId: string, input: InstallTemplate): InstalledTemplate {
	const parsed = InstallSchema.parse(input);
	return installTemplate(ctx, projectId, requireTemplate(ctx, parsed.template), parsed);
}

/** `install` with the template itself, e.g. one that isn't in the gallery. */
export function installTemplate(
	ctx: Ctx,
	projectId: string,
	whole: Template,
	input: InstallTemplate
): InstalledTemplate {
	requireProject(ctx, projectId);
	const parsed = InstallSchema.parse(input);
	const front = parsed.portsNode === parsed.node ? null : parsed.portsNode;
	const template = laidOut(whole, !!front);
	// a template saved before templates refused them: only an install admin opens private networks
	if (template.services.some((s) => s.config.networking?.privateNetworks?.length)) {
		requireInstallAdmin(ctx, 'open private networks past containment');
	}
	const opensPorts = template.services.some((s) => s.config.networking?.publicPorts?.length);
	if (opensPorts) {
		requireInstallAdmin(ctx, 'open ports to the internet');
		if (!parsed.node) {
			throw new AppError(
				'validation_failed',
				front
					? `Choose the machine ${template.name} runs on`
					: `${template.name} opens ports to the internet: choose the machine they open on`
			);
		}
	} else if (front) {
		throw new AppError('validation_failed', `${template.name} doesn't open ports to the internet`);
	}
	for (const id of [parsed.environment, parsed.deploy]) {
		if (id && requireEnvironment(ctx, id).projectId !== projectId) throw notFound('Environment');
	}
	for (const id of [parsed.node, front]) {
		if (id && !ctx.db.select({ id: node.id }).from(node).where(eq(node.id, id)).get()) {
			throw notFound('Node');
		}
	}
	const answers = answersFor(template, parsed.answers);
	// variables get the domain exactly as the service does: a certificate is for that spelling
	for (const { domain } of template.services) {
		if (domain) answers[domain.question] = domainAnswer(template, domain.question, answers);
	}

	// names the services get: their own, made unique in the project
	const taken = new Set(
		ctx.db
			.select({ name: service.name })
			.from(service)
			.where(eq(service.projectId, projectId))
			.all()
			.map((r) => r.name.toLowerCase())
	);
	const names = new Map<string, string>();
	for (const s of template.services) {
		let name = s.name;
		for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${s.name}-${n}`;
		taken.add(name.toLowerCase());
		names.set(s.key, name);
	}

	const origin = parsed.position ?? { x: 0, y: 0 };
	const sealed = sealedKeysOf(template);
	const now = new Date();
	const { created, secrets } = ctx.db.transaction((tx) => {
		const environments = tx
			.select({ id: environment.id, name: environment.name })
			.from(environment)
			.where(eq(environment.projectId, projectId))
			.orderBy(environment.createdAt, environment.id)
			.all();
		// two environments can't open the same ports on a machine, or have the same domain
		const main = parsed.environment ?? parsed.deploy ?? environments[0]?.id;
		const perEnvironment = new Map(
			environments.map((env) => [env.id, variablesFor(template, names, answers, now)])
		);
		const revealed: InstalledTemplate['secrets'] = [];
		for (const env of environments) {
			const envVars = perEnvironment.get(env.id)!;
			for (const s of template.services) {
				const svcVars = envVars.get(s.key)!;
				for (const [key, value] of Object.entries(s.variables)) {
					if (typeof value !== 'string' && value.revealOnce) {
						revealed.push({
							service: names.get(s.key)!,
							key,
							label: value.label ?? key,
							environment: env.name,
							value: svcVars[key]!
						});
					}
				}
			}
		}
		const services = template.services.map((s) => {
			const files = s.config.deploy?.files?.map((f) => ({
				path: f.path,
				content: rewrite(f.content, names, answers)
			}));
			// start order names the services by what they're called on the canvas
			const dependsOn = s.config.deploy?.dependsOn?.map((key) => names.get(key) ?? key);
			const runsOn = s.front ? front : parsed.node;
			const config = mergeConfig(DEFAULT_SERVICE_CONFIG, {
				...s.config,
				source: { type: 'image', image: s.image },
				deploy: {
					...s.config.deploy,
					...(files ? { files } : {}),
					...(dependsOn ? { dependsOn } : {}),
					...(runsOn ? { node: runsOn } : {})
				}
			});
			const row = tx
				.insert(service)
				.values({
					id: newId('service'),
					projectId,
					name: names.get(s.key)!,
					kind: s.database ? 'database' : 'image',
					icon: s.database ?? s.icon ?? null,
					positionX: origin.x + s.position.x,
					positionY: origin.y + s.position.y
				})
				.returning()
				.get();
			const host = s.domain ? answers[s.domain.question]! : null;
			const elsewhere = mergeConfig(config, { networking: { publicPorts: [] } });
			const here = mergeConfig(config, {
				networking: {
					certificate: s.domain?.certificate ? host : null,
					publicPortsNode: config.networking.publicPorts?.length ? front : null
				}
			});
			for (const env of environments) {
				tx.insert(serviceInstance).values({ serviceId: row.id, environmentId: env.id }).run();
				if (host && env.id === main) {
					addUnchecked(ctx, tx, { serviceId: row.id, environmentId: env.id, hostname: host });
				}
				const values = perEnvironment.get(env.id)!.get(s.key)!;
				saveStaged(tx, env.id, row.id, {
					create: true,
					config: diffConfig(DEFAULT_SERVICE_CONFIG, env.id === main ? here : elsewhere),
					variables: {
						set: Object.fromEntries(
							Object.entries(values).map(([key, value]) => [key, ctx.secrets.encrypt(value)])
						),
						unset: []
					}
				});
				for (const key of sealed.get(s.key) ?? []) {
					tx.insert(sealedVariable)
						.values({ environmentId: env.id, serviceId: row.id, scope: scopeOf(row.id), key })
						.onConflictDoNothing()
						.run();
				}
			}
			return { key: s.key, id: row.id, name: row.name };
		});
		return { created: services, secrets: revealed };
	});
	sealsChanged();
	for (const s of created) publish({ type: 'services', projectId, serviceId: s.id });
	publish({ type: 'changes', projectId });

	const deployments = parsed.deploy
		? changes
				.deploy(ctx, parsed.deploy)
				.filter((d) => created.some((s) => s.id === d.serviceId))
				.map((d) => ({ id: d.id, serviceId: d.serviceId }))
		: [];
	return {
		template: { id: template.id, version: template.version, name: template.name },
		services: created,
		deployments,
		notes: template.notes.map((note) => rewrite(note, names, answers)),
		secrets
	};
}
