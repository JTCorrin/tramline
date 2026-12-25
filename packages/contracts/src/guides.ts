import { z } from 'zod';
import { EntityId } from './ids';

export const GUIDE_TOPICS = ['Deploy', 'Data', 'Domains', 'Machines'] as const;

/** A step-by-step guide that can be put on a project's canvas. */
export const GuideSummary = z.object({
	/** e.g. `backups` */
	id: z.string(),
	/** What it helps with, as a task: "Set up backups". */
	title: z.string(),
	summary: z.string(),
	topic: z.enum(GUIDE_TOPICS),
	/** Other words people search for it by. */
	keywords: z.array(z.string()),
	/** How many steps it has. */
	steps: z.number().int(),
	/** The documentation page about the same thing. */
	docs: z.string(),
	/** It fits what's on this canvas now; false when no environment was given. */
	suggested: z.boolean()
});
export type GuideSummary = z.infer<typeof GuideSummary>;

/** What a step's button opens. A guide never changes anything by itself. */
export const GuideAction = z.discriminatedUnion('type', [
	z.object({ type: z.literal('add'), label: z.string(), kind: z.enum(['repo', 'postgres']) }),
	/** The guide's service, on one of its tabs. */
	z.object({
		type: z.literal('service'),
		label: z.string(),
		tab: z.enum(['deployments', 'variables', 'backups', 'settings']),
		/** The part of the tab to scroll to. */
		section: z.enum(['networking']).optional()
	}),
	z.object({ type: z.literal('page'), label: z.string(), page: z.enum(['settings', 'nodes']) })
]);
export type GuideAction = z.infer<typeof GuideAction>;

export const GuideStep = z.object({
	id: z.string(),
	title: z.string(),
	/** Plain text, with `**bold**` and `` `code` ``. */
	body: z.string(),
	done: z.boolean(),
	/** Tramline can tell when it's done, so there's nothing to tick. */
	automatic: z.boolean(),
	/** It can be skipped. */
	optional: z.boolean(),
	/** Someone ticked or skipped it. */
	ticked: z.boolean(),
	action: GuideAction.nullable()
});
export type GuideStep = z.infer<typeof GuideStep>;

/** A guide on a canvas, with how far this environment has got. */
export const CanvasGuide = z.object({
	id: z.string(),
	/** Which guide it is, e.g. `backups`. */
	guide: z.string(),
	title: z.string(),
	docs: z.string(),
	position: z.object({ x: z.number(), y: z.number() }),
	/** The service it's about, and those it could be about; null for a guide about none. */
	service: z
		.object({
			id: z.string().nullable(),
			options: z.array(z.object({ id: z.string(), name: z.string() }))
		})
		.nullable(),
	steps: z.array(GuideStep),
	/** What to know once every step is done. */
	finish: z.string()
});
export type CanvasGuide = z.infer<typeof CanvasGuide>;

const position = z.object({ x: z.number(), y: z.number() });

export const AddGuide = z
	.object({
		guide: z.string().max(64),
		/** Ignored when the guide can't be about it. */
		serviceId: EntityId.optional(),
		/** Beside what's on the canvas when left out. */
		position: position.optional()
	})
	.strict();
export type AddGuide = z.infer<typeof AddGuide>;

export const UpdateGuide = z
	.object({
		position: position.optional(),
		serviceId: EntityId.optional(),
		/** Ticks (or unticks) a step Tramline can't check, or skips an optional one. */
		step: z
			.object({ id: z.string().max(64), ticked: z.boolean() })
			.strict()
			.optional()
	})
	.strict();
export type UpdateGuide = z.infer<typeof UpdateGuide>;
