import { z } from 'zod';
import { EntityId } from './ids';
import { DATABASE_ENGINES, NetworkingConfig, ServiceConfigPatch } from './services';
import { VariableKey } from './variables';

/**
 * Templates: a whole stack (services, volumes, references and generated
 * secrets) added to a project at once, from Tramline's gallery or the
 * organization's own templates. A template is the `tramline.json` format:
 * what each service is, and what it needs.
 *
 * In variable values and file contents:
 *
 * - `${{ answers.KEY }}` is replaced at install by the answer to a question;
 * - `${{ Service.KEY }}` names another service by its key in the template,
 *   and is rewritten to the name it gets on the canvas;
 * - anything else is an ordinary reference, resolved when it deploys.
 */

const KEY = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, 'Use lowercase letters, numbers and dashes');

/** Something to ask whoever installs the template, e.g. the site's URL. */
export const TemplateQuestion = z.object({
	key: VariableKey,
	label: z.string().min(1).max(80),
	description: z.string().max(300).optional(),
	placeholder: z.string().max(200).optional(),
	default: z.string().max(500).optional(),
	required: z.boolean().default(false),
	/** Asked for with a password field, and stored sealed. */
	secret: z.boolean().default(false)
});
export type TemplateQuestion = z.infer<typeof TemplateQuestion>;

/** A value Tramline makes at install: a new one for each environment. */
export const GeneratedValue = z.discriminatedUnion('generate', [
	z.object({
		generate: z.literal('secret'),
		/** Characters; alphanumeric (default) or lowercase hex (`encoding: 'hex'`). */
		length: z.number().int().min(16).max(128).default(40),
		encoding: z.enum(['alphanumeric', 'hex']).default('alphanumeric'),
		sealed: z.boolean().default(true),
		/** Show once in the install response so external clients can copy it without SSH. */
		revealOnce: z.boolean().default(false),
		/** Display label when revealed once. */
		label: z.string().min(1).max(80).optional()
	}),
	z.object({
		/** An HS256 JWT signed with another of the same service's variables (a generated secret). */
		generate: z.literal('jwt'),
		secret: VariableKey,
		claims: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
		/** How long it's valid, in years from install. */
		years: z.number().int().min(1).max(20).default(10),
		sealed: z.boolean().default(true),
		revealOnce: z.boolean().default(false),
		label: z.string().min(1).max(80).optional()
	}),
	z.object({
		/** A self-hosted Convex admin key derived from a generated 64-char hex INSTANCE_SECRET. */
		generate: z.literal('convex-admin-key'),
		secret: VariableKey,
		instanceName: VariableKey,
		sealed: z.boolean().default(true),
		revealOnce: z.boolean().default(true),
		label: z.string().min(1).max(80).optional()
	})
]);
export type GeneratedValue = z.infer<typeof GeneratedValue>;

export const TemplateService = z.object({
	/** How the template refers to it: `${{ db.POSTGRES_PASSWORD }}`. */
	key: KEY,
	/** Its name on the canvas, made unique if the project has one already. */
	name: KEY,
	/** A service icon (`postgres`, `redis`…) or a lucide icon name. */
	icon: z.string().max(40).optional(),
	/**
	 * It's this kind of database, as one added from the canvas is: it's backed
	 * up with the engine's own dump, and (Postgres) can have the TCP proxy.
	 * Its icon is the engine's.
	 */
	database: z.enum(DATABASE_ENGINES).optional(),
	/** A registry image, pinned by digest: `supabase/gotrue:v2.197.0@sha256:…`. */
	image: z.string().regex(/^[^\s@]+@sha256:[0-9a-f]{64}$/, 'Pin the image by digest'),
	/** Deploy, networking and volume settings, as a hand-built service has them. */
	config: ServiceConfigPatch.omit({ source: true, build: true })
		// opening private networks past containment is for an install admin, after installing
		.refine((config) => !config.networking?.privateNetworks?.length, {
			message: "A template can't open private networks; an admin opens them after installing",
			path: ['networking', 'privateNetworks']
		})
		.default({}),
	/**
	 * The question whose answer is a domain of the user's: it's added to the
	 * service, to be proven with DNS as any custom domain is. With
	 * `certificate`, the service is given its certificate too.
	 */
	domain: z.object({ question: z.string(), certificate: z.boolean().default(false) }).optional(),
	variables: z.record(VariableKey, z.union([z.string().max(4096), GeneratedValue])).default({}),
	/**
	 * For a service with public ports: what's different when they open on
	 * another machine, which passes connections on to it. Its variables are
	 * added to the others.
	 */
	forwarded: z
		.object({
			networking: NetworkingConfig.pick({ port: true, privatePort: true, publicPorts: true })
				.partial()
				.strict()
				.default({}),
			variables: z.record(VariableKey, z.union([z.string().max(4096), GeneratedValue])).default({})
		})
		.strict()
		.optional(),
	/** Only added when the ports open on another machine, and runs there. */
	front: z.boolean().default(false),
	/** Where it sits on the canvas, relative to the template's first service. */
	position: z.object({ x: z.number(), y: z.number() }).default({ x: 0, y: 0 })
});
export type TemplateService = z.input<typeof TemplateService>;

export const Template = z
	.object({
		id: KEY,
		/** Bumped whenever what it installs changes. */
		version: z.number().int().positive(),
		name: z.string().min(1).max(60),
		/** One line for the gallery. */
		tagline: z.string().min(1).max(120),
		description: z.string().max(2000),
		icon: z.string().max(40),
		tags: z.array(z.string().max(30)).max(8).default([]),
		docsUrl: z
			.url({ protocol: /^https?$/ })
			.max(512)
			.optional(),
		questions: z.array(TemplateQuestion).max(10).default([]),
		services: z.array(TemplateService).min(1).max(20),
		/**
		 * About how much disk its images take on a node once pulled (GB), before any
		 * data, so it's clear what it needs alongside the memory it reserves.
		 */
		diskGb: z.number().positive().max(1000).optional(),
		/** What to know once it's added, e.g. where Studio is. Shown after install. */
		notes: z.array(z.string().max(500)).max(10).default([])
	})
	.superRefine((template, ctx) => {
		const keys = new Set(template.services.map((s) => s.key));
		const opens = (s: (typeof template.services)[number]) =>
			!!s.config.networking?.publicPorts?.length;
		for (const s of template.services) {
			const { domain } = s;
			if (s.forwarded && !opens(s)) {
				ctx.addIssue({
					code: 'custom',
					message: `${s.key} says what changes when its ports are forwarded, but opens none`
				});
			}
			if (s.front && (opens(s) || !template.services.some(opens))) {
				ctx.addIssue({
					code: 'custom',
					message: `${s.key} is for the machine another service's ports are forwarded from, so that has to open some, and it can't itself`
				});
			}
			if (domain && !template.questions.some((q) => q.key === domain.question && q.required)) {
				ctx.addIssue({
					code: 'custom',
					message: `${s.key}'s domain is the answer to ${domain.question}, which isn't a required question`
				});
			}
			for (const key of s.config.deploy?.dependsOn ?? []) {
				if (!keys.has(key) || key === s.key) {
					ctx.addIssue({
						code: 'custom',
						message: `${s.key} starts after ${key}, which isn't another of the template's services`
					});
				}
			}
		}
	});
export type Template = z.infer<typeof Template>;
export type TemplateInput = z.input<typeof Template>;

/** What the gallery shows of a template. */
export const TemplateSummary = z.object({
	id: z.string(),
	/** Tramline's gallery, or one the organization saved for itself. */
	source: z.enum(['gallery', 'organization']),
	version: z.number(),
	name: z.string(),
	tagline: z.string(),
	description: z.string(),
	icon: z.string(),
	tags: z.array(z.string()),
	docsUrl: z.string().nullable(),
	questions: z.array(TemplateQuestion),
	services: z.array(
		z.object({
			key: z.string(),
			name: z.string(),
			icon: z.string().nullable(),
			image: z.string(),
			publicDomain: z.boolean(),
			volume: z.boolean(),
			/** TCP ports it opens to the internet, on the machine chosen for it. */
			publicPorts: z.array(z.number()),
			/** Only added when those open on another machine, and runs there. */
			front: z.boolean()
		})
	),
	/** What its services reserve together (`front` ones aside), so it's clear what it needs from a node. */
	requests: z.object({ memoryMb: z.number(), cpus: z.number(), diskGb: z.number().nullable() }),
	notes: z.array(z.string())
});
export type TemplateSummary = z.infer<typeof TemplateSummary>;

/** A template's id: lowercase letters, numbers and dashes. */
export const TEMPLATE_ID = KEY;

/**
 * Exports an environment as a template: what to call it. Its services come
 * from the environment as they'd be on its next deploy.
 */
export const ExportTemplate = z
	.object({
		id: KEY,
		name: z.string().trim().min(1).max(60),
		tagline: z.string().trim().min(1).max(120),
		description: z.string().trim().max(2000).default(''),
		/** Save it among the organization's templates too, replacing one of the same id. */
		save: z.boolean().default(false)
	})
	.strict();
export type ExportTemplate = z.input<typeof ExportTemplate>;

/** An environment as a template, and what couldn't go in it. */
export const ExportedTemplate = z.object({
	template: Template,
	/** Services left out, and why: built from source, say, or never deployed. */
	leftOut: z.array(z.object({ service: z.string(), reason: z.string() })),
	/** What changed on the way: sealed values made new secrets, shared variables made questions. */
	notes: z.array(z.string()),
	/** It was saved among the organization's templates (as this version). */
	saved: z.object({ version: z.number() }).nullable()
});
export type ExportedTemplate = z.infer<typeof ExportedTemplate>;

export const InstallTemplate = z
	.object({
		template: KEY,
		/** Answers to its questions, by key. */
		answers: z
			.record(z.string().max(128), z.string().max(500))
			.refine((r) => Object.keys(r).length <= 50, 'Too many answers')
			.default({}),
		/** Where on the canvas its first service goes. */
		position: z.object({ x: z.number(), y: z.number() }).optional(),
		/** Run all its services on this node (its id); null lets Tramline choose one with room for each. */
		node: EntityId.nullable().default(null),
		/**
		 * For a template that opens public ports: open them on this node instead,
		 * which passes connections on to `node`. For a server at home behind a VPS.
		 */
		portsNode: EntityId.nullable().default(null),
		/**
		 * The environment that gets what only one can have, public ports and
		 * domains: the one it's deployed in, unless this says, or else the first.
		 */
		environment: EntityId.nullable().default(null),
		/** Deploy it in this environment straight away, instead of leaving it staged. */
		deploy: EntityId.nullable().default(null)
	})
	.strict();
export type InstallTemplate = z.input<typeof InstallTemplate>;

export const InstalledTemplate = z.object({
	template: z.object({ id: z.string(), version: z.number(), name: z.string() }),
	/** The services it added, by their key in the template. */
	services: z.array(z.object({ key: z.string(), id: z.string(), name: z.string() })),
	/** Deployments started, when it was deployed straight away. */
	deployments: z.array(z.object({ id: z.string(), serviceId: z.string() })),
	notes: z.array(z.string()),
	/** One-time generated credentials (shown once after install; never listed again). */
	secrets: z
		.array(
			z.object({
				service: z.string(),
				key: z.string(),
				label: z.string(),
				environment: z.string(),
				value: z.string()
			})
		)
		.default([])
});
export type InstalledTemplate = z.infer<typeof InstalledTemplate>;
