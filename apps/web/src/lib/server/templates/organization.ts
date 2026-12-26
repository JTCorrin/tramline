import {
	DATABASE_ENGINES,
	DEFAULT_SERVICE_CONFIG,
	ExportTemplate as ExportSchema,
	Template as TemplateSchema,
	type DatabaseEngine,
	type ExportTemplate,
	type ExportedTemplate,
	type GeneratedValue,
	type Template,
	type TemplateInput,
	type TemplateQuestion
} from '@tramline/contracts';
import { and, asc, desc, eq, isNotNull } from 'drizzle-orm';
import { AppError, notFound } from '../api/errors';
import { deployment, organizationTemplate, sealedVariable } from '../db/schema';
import { requireEnvironment } from '../domain/access';
import type { Ctx } from '../domain/context';
import { diffConfig, scopeOf } from '../domain/staging';
import { loadEnvironmentState } from '../domain/state';

/**
 * An organization's own templates: saved from one of its environments, or
 * uploaded as a `tramline.json`. They sit beside Tramline's gallery, and
 * only the organization sees them.
 */

export function listOwn(ctx: Ctx): Template[] {
	return ctx.db
		.select({ template: organizationTemplate.template })
		.from(organizationTemplate)
		.where(eq(organizationTemplate.organizationId, ctx.organizationId))
		.orderBy(asc(organizationTemplate.key))
		.all()
		.map((r) => TemplateSchema.parse(r.template));
}

export function findOwn(ctx: Ctx, id: string): Template | null {
	const row = ctx.db
		.select({ template: organizationTemplate.template })
		.from(organizationTemplate)
		.where(
			and(
				eq(organizationTemplate.organizationId, ctx.organizationId),
				eq(organizationTemplate.key, id)
			)
		)
		.get();
	return row ? TemplateSchema.parse(row.template) : null;
}

/**
 * Saves a template for the organization, checked against the format. Saving
 * over one of the same id replaces it, one version on. A gallery template's
 * id is refused, so a saved one can never stand in for Tramline's own.
 */
export function save(ctx: Ctx, input: TemplateInput, galleryIds: Set<string>): Template {
	const result = TemplateSchema.safeParse(input);
	if (!result.success) {
		throw new AppError(
			'validation_failed',
			result.error.issues
				.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
				.slice(0, 5)
				.join('; ')
		);
	}
	const parsed = result.data;
	const open = parsed.services.find((s) => s.config.networking?.publicPorts?.length);
	if (open) {
		throw new AppError(
			'validation_failed',
			`${open.name}: a saved template can't open public ports; an admin opens them after installing`
		);
	}
	if (galleryIds.has(parsed.id)) {
		throw new AppError(
			'conflict',
			`${parsed.id} is one of Tramline's own templates; give yours another id`
		);
	}
	const existing = findOwn(ctx, parsed.id);
	const template = existing
		? { ...parsed, version: Math.max(parsed.version, existing.version + 1) }
		: parsed;
	ctx.db
		.insert(organizationTemplate)
		.values({
			organizationId: ctx.organizationId,
			key: template.id,
			template,
			createdBy: ctx.userId === 'system' ? null : ctx.userId
		})
		.onConflictDoUpdate({
			target: [organizationTemplate.organizationId, organizationTemplate.key],
			set: { template, updatedAt: new Date() }
		})
		.run();
	return template;
}

export function remove(ctx: Ctx, id: string) {
	const deleted = ctx.db
		.delete(organizationTemplate)
		.where(
			and(
				eq(organizationTemplate.organizationId, ctx.organizationId),
				eq(organizationTemplate.key, id)
			)
		)
		.returning({ key: organizationTemplate.key })
		.all();
	if (!deleted.length) throw notFound('Template');
}

// ---- exporting an environment ---------------------------------------------------

const PINNED = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const MAX_QUESTIONS = 10;
const MAX_VALUE = 4096;

/**
 * Names that hold credentials. A template never carries one: even when it
 * isn't sealed (a database's generated password, say), it's made new on
 * each install, as a sealed one is.
 */
const SECRET_NAME = /PASS(WORD)?|SECRET|TOKEN|PRIVATE|CREDENTIAL|API_?KEY|(^|_)KEY$|(^|_)SALT$/i;

/** It's sealed, or by its name a credential written out (not one assembled from references). */
const isSecret = (name: string, value: string, isSealed: boolean) =>
	isSealed || (SECRET_NAME.test(name) && !value.includes('${{'));

/** A canvas name as a template key: lowercase letters, numbers and dashes, starting with a letter. */
function keyOf(name: string, taken: Set<string>) {
	let base = name
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^[^a-z]+/, '')
		.replace(/-+$/, '')
		.slice(0, 28);
	if (!base) base = 'service';
	let key = base;
	for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
	taken.add(key);
	return key;
}

/** The image a service last ran in the environment, pinned by digest, if it ran one. */
function pinnedImage(ctx: Ctx, serviceId: string, environmentId: string, configured: string) {
	if (PINNED.test(configured)) return configured;
	const row = ctx.db
		.select({ resolvedImage: deployment.resolvedImage })
		.from(deployment)
		.where(
			and(
				eq(deployment.serviceId, serviceId),
				eq(deployment.environmentId, environmentId),
				isNotNull(deployment.resolvedImage)
			)
		)
		.orderBy(desc(deployment.createdAt))
		.get();
	const resolved = row?.resolvedImage;
	if (!resolved || !PINNED.test(resolved)) return null;
	// keep the tag it was configured with, where it's the same image, so it reads well
	const [repo, digest] = resolved.split('@') as [string, string];
	const tagged = configured.split('@')[0]!;
	const untagged = tagged.replace(/:[^/:]+$/, '');
	return untagged === repo || `docker.io/library/${untagged}` === repo || tagged === repo
		? `${tagged}@${digest}`
		: resolved;
}

/**
 * An environment as a template: its services as they'd be on the next
 * deploy, images pinned to the digests they last ran, and references
 * rewritten to the template's keys. Nothing sealed leaves: a sealed
 * variable becomes a secret generated on install, and a sealed shared one a
 * secret question. Shared variables become questions, defaulting to their
 * value. Services built from source, or never deployed, are left out.
 */
export function exportEnvironment(
	ctx: Ctx,
	environmentId: string,
	input: ExportTemplate
): ExportedTemplate {
	const meta = ExportSchema.parse(input);
	const env = requireEnvironment(ctx, environmentId);
	const state = loadEnvironmentState(ctx.db, ctx.secrets, env);
	const sealed = new Set(
		ctx.db
			.select({ scope: sealedVariable.scope, key: sealedVariable.key })
			.from(sealedVariable)
			.where(eq(sealedVariable.environmentId, env.id))
			.all()
			.map((r) => `${r.scope}/${r.key}`)
	);

	const leftOut: ExportedTemplate['leftOut'] = [];
	const notes: string[] = [];
	const present = state.services.filter((s) => s.applied || s.staged.create);

	// which services go in, and the key each gets
	const taken = new Set<string>();
	const included: { s: (typeof present)[number]; key: string; image: string }[] = [];
	for (const s of present) {
		const source = s.effective.source;
		if (s.service.kind === 'bucket') {
			leftOut.push({
				service: s.service.name,
				reason: "A bucket: templates don't make buckets yet"
			});
			continue;
		}
		if (source?.type !== 'image') {
			leftOut.push({
				service: s.service.name,
				reason: source ? 'Built from a repository: a template runs images' : 'Has no source yet'
			});
			continue;
		}
		const image = pinnedImage(ctx, s.service.id, env.id, source.image);
		if (!image) {
			leftOut.push({
				service: s.service.name,
				reason: 'Hasn’t run here yet, so there’s no digest to pin its image to'
			});
			continue;
		}
		included.push({ s, key: keyOf(s.service.name, taken), image });
	}
	if (!included.length) {
		throw new AppError(
			'validation_failed',
			'Nothing here can go in a template: it needs a service that runs an image and has deployed'
		);
	}
	const keyByName = new Map(included.map((i) => [i.s.service.name, i.key]));
	const leftOutNames = new Set(leftOut.map((l) => l.service));

	// shared variables a service refers to become questions
	const questions = new Map<string, TemplateQuestion>();
	const ask = (key: string) => {
		if (questions.has(key)) return true;
		if (questions.size >= MAX_QUESTIONS) return false;
		const value = state.shared.effective[key] ?? '';
		const secret = isSecret(key, value, sealed.has(`${scopeOf(null)}/${key}`));
		const usable = !secret && value && !value.includes('${{') && value.length <= 500;
		questions.set(key, {
			key,
			label: key,
			required: !usable,
			secret,
			...(usable ? { default: value } : {})
		});
		return true;
	};

	/** A variable value with its references rewritten for the template; null if it can't be. */
	const rewrite = (value: string, where: string) => {
		let ok = true;
		const out = value.replace(
			/\$\{\{\s*(?:([A-Za-z0-9_-]+)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
			(whole, namespace: string | undefined, key: string) => {
				if (!namespace) return whole;
				if (namespace === 'shared') {
					if (ask(key)) return `\${{ answers.${key} }}`;
					ok = false;
					return whole;
				}
				const target = keyByName.get(namespace);
				if (target) return `\${{ ${target}.${key} }}`;
				if (leftOutNames.has(namespace)) {
					notes.push(
						`${where} refers to ${namespace}, which isn't in the template; set it after installing.`
					);
				}
				return whole;
			}
		);
		return ok ? out : null;
	};

	const origin = { x: included[0]!.s.service.positionX, y: included[0]!.s.service.positionY };
	const services = included.map(({ s, key, image }) => {
		const config = diffConfig(DEFAULT_SERVICE_CONFIG, s.effective);
		delete config.source;
		delete config.build;
		if (config.deploy) {
			// the node is this installation's; start order names services by key
			delete config.deploy.node;
			if (config.deploy.dependsOn) {
				const deps = config.deploy.dependsOn
					.map((name) => keyByName.get(name))
					.filter((k): k is string => !!k && k !== key);
				if (deps.length) config.deploy.dependsOn = deps;
				else delete config.deploy.dependsOn;
			}
			if (!Object.keys(config.deploy).length) delete config.deploy;
		}
		if (config.networking) {
			if (config.networking.privateNetworks?.length) {
				notes.push(
					`${s.service.name} could reach private networks here; that's for an admin to open again after installing.`
				);
			}
			delete config.networking.privateNetworks;
			if (config.networking.publicPorts?.length) {
				notes.push(
					`${s.service.name} has ports open to the internet here (${config.networking.publicPorts.map((p) => p.port).join(', ')}); that's for an admin to open again after installing.`
				);
			}
			delete config.networking.publicPorts;
			delete config.networking.publicPortsNode;
			// it goes with a domain, which stays with this service
			delete config.networking.certificate;
			if (config.networking.tcpAllowlist?.length) {
				notes.push(
					`${s.service.name}'s TCP proxy allowlist was left out; add addresses after installing.`
				);
			}
			delete config.networking.tcpAllowlist;
			if (!Object.keys(config.networking).length) delete config.networking;
		}

		const variables: Record<string, string | GeneratedValue> = {};
		for (const [name, value] of Object.entries(s.effectiveVariables)) {
			const where = `${s.service.name}.${name}`;
			const isSealed = sealed.has(`${scopeOf(s.service.id)}/${name}`);
			if (isSecret(name, value, isSealed)) {
				const length = Math.min(128, Math.max(16, value.length));
				const hex = /^[0-9a-f]+$/.test(value) && value.length >= 16;
				variables[name] = {
					generate: 'secret',
					length,
					encoding: hex ? 'hex' : 'alphanumeric',
					sealed: true,
					revealOnce: false
				};
				notes.push(
					`${where} ${isSealed ? 'was sealed' : 'looks like a credential'}, so each install makes a new random ${hex ? 'hex ' : ''}secret of ${length} characters, sealed. If it needs a particular format (a key pair, a JWT), set it after installing.`
				);
				continue;
			}
			const rewritten = rewrite(value, where);
			if (rewritten === null) {
				leftOut.push({
					service: where,
					reason: `Refers to more than ${MAX_QUESTIONS} shared variables`
				});
			} else if (rewritten.length > MAX_VALUE) {
				leftOut.push({ service: where, reason: `Longer than ${MAX_VALUE} characters` });
			} else {
				variables[name] = rewritten;
			}
		}

		const engine =
			s.service.kind === 'database' &&
			(DATABASE_ENGINES as readonly string[]).includes(s.service.icon ?? '')
				? (s.service.icon as DatabaseEngine)
				: undefined;
		return {
			key,
			name: key,
			...(engine
				? { database: engine }
				: s.service.icon
					? { icon: s.service.icon.slice(0, 40) }
					: {}),
			image,
			config,
			variables,
			position: { x: s.service.positionX - origin.x, y: s.service.positionY - origin.y }
		};
	});
	if (included.some((i) => i.s.effective.volume.mountPath)) {
		notes.push('Volumes come empty: a template carries settings, not data.');
	}

	const result = TemplateSchema.safeParse({
		id: meta.id,
		version: 1,
		name: meta.name,
		tagline: meta.tagline,
		description: meta.description,
		icon: 'layout-template',
		tags: [],
		questions: [...questions.values()],
		services,
		notes: []
	} satisfies TemplateInput);
	if (!result.success) {
		const issue = result.error.issues[0]!;
		throw new AppError(
			'validation_failed',
			`This environment doesn't make a valid template: ${issue.path.join('.')}: ${issue.message}`
		);
	}
	return { template: result.data, leftOut, notes: [...new Set(notes)], saved: null };
}
