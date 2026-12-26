import { z } from 'zod';
import { EntityId } from './ids';

export const GUIDE_TOPICS = ['Deploy', 'Data', 'Domains', 'Machines', 'Providers'] as const;

/** A step-by-step guide that can be put on a canvas. */
export const GuideSummary = z.object({
	/** e.g. `backups` */
	id: z.string(),
	/** What it helps with, as a task: "Set up backups". */
	title: z.string(),
	summary: z.string(),
	/** Where it goes: a project's canvas, or the Nodes canvas, which only install admins can change. */
	canvas: z.enum(['project', 'nodes']),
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
	/** A template of the gallery's, ready to fill in. */
	z.object({ type: z.literal('template'), label: z.string(), template: z.string() }),
	/** The guide's service, on one of its tabs. */
	z.object({
		type: z.literal('service'),
		label: z.string(),
		tab: z.enum(['deployments', 'variables', 'backups', 'settings']),
		/** The part of the tab to scroll to. */
		section: z.enum(['networking']).optional()
	}),
	z.object({ type: z.literal('page'), label: z.string(), page: z.enum(['settings', 'nodes']) }),
	/** A page of the documentation, for a step done somewhere else. */
	z.object({
		type: z.literal('docs'),
		label: z.string(),
		page: z.string(),
		anchor: z.string().optional()
	}),
	/** Something on the Nodes canvas. */
	z.object({
		type: z.literal('infra'),
		label: z.string(),
		/** `drain` and `inspect` are about the guide's machine. */
		open: z.enum(['add', 'tunnel', 'provider', 'machine', 'pool', 'drain', 'inspect']),
		/** The provider to connect, or to make a machine at; `manual` for a machine you already have. */
		adapter: z.string().optional()
	})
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

/**
 * A guide on the Nodes canvas, with how far this install has got. Where it is
 * on the canvas is kept in the browser, as for everything else there.
 */
export const NodesGuide = CanvasGuide.omit({ position: true, service: true }).extend({
	/** The machine it's about, and those it could be about; null for a guide about none. */
	machine: z
		.object({
			id: z.string().nullable(),
			options: z.array(z.object({ id: z.string(), name: z.string() }))
		})
		.nullable()
});
export type NodesGuide = z.infer<typeof NodesGuide>;

const position = z.object({ x: z.number(), y: z.number() });

/** Ticks (or unticks) a step Tramline can't check, or skips an optional one. */
const TickStep = z.object({ id: z.string().max(64), ticked: z.boolean() }).strict();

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
		step: TickStep.optional()
	})
	.strict();
export type UpdateGuide = z.infer<typeof UpdateGuide>;

export const AddNodesGuide = z
	.object({
		guide: z.string().max(64),
		/** The machine it's about; ignored when it's about none. */
		nodeId: EntityId.optional()
	})
	.strict();
export type AddNodesGuide = z.infer<typeof AddNodesGuide>;

export const UpdateNodesGuide = z
	.object({ nodeId: EntityId.optional(), step: TickStep.optional() })
	.strict();
export type UpdateNodesGuide = z.infer<typeof UpdateNodesGuide>;
