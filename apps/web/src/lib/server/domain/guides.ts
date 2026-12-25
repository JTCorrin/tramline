import type {
	AddGuide,
	CanvasGuide,
	CanvasService,
	GuideSummary,
	UpdateGuide
} from '@tramline/contracts';
import { and, asc, eq } from 'drizzle-orm';
import { AppError, notFound } from '../api/errors';
import { canvasGuide, type environment } from '../db/schema';
import { publish } from '../events';
import { Facts } from '../guides/facts';
import { GUIDES, type GuideDefinition } from '../guides/guides';
import { newId } from '../ids';
import { requireEnvironment, requireService } from './access';
import type { Ctx } from './context';
import { latestStatuses } from './deployments';
import { loadEnvironmentState, type EnvironmentState } from './state';

type Row = typeof canvasGuide.$inferSelect;
type Environment = typeof environment.$inferSelect;
type Statuses = Map<string, CanvasService['status']>;

/** Room a guide takes on the canvas, with a gap. */
const WIDTH = 380;

const find = (id: string) => GUIDES.find((guide) => guide.id === id);

function load(ctx: Ctx, env: Environment) {
	return {
		state: loadEnvironmentState(ctx.db, ctx.secrets, env),
		statuses: latestStatuses(ctx.db, env.id) as Statuses
	};
}

/** Every guide; with an environment, which ones fit what's on its canvas. */
export function list(ctx: Ctx, environmentId?: string): GuideSummary[] {
	let facts: Facts | undefined;
	if (environmentId) {
		const { state, statuses } = load(ctx, requireEnvironment(ctx, environmentId));
		facts = new Facts(ctx, state, statuses, null);
	}
	return GUIDES.map((guide) => ({
		id: guide.id,
		title: guide.title,
		summary: guide.summary,
		topic: guide.topic,
		keywords: guide.keywords,
		steps: guide.steps.length,
		docs: guide.docs,
		suggested: !!facts && guide.suggest(facts)
	}));
}

/** The service a guide is about: the one chosen, or the only one it could be. */
function targetOf(guide: GuideDefinition, serviceId: string | null, state: EnvironmentState) {
	const options = guide.about ? state.services.filter(guide.about) : [];
	const chosen = options.find((svc) => svc.service.id === serviceId);
	return { options, target: chosen ?? (options.length === 1 ? options[0]! : null) };
}

function toDto(
	ctx: Ctx,
	row: Row,
	guide: GuideDefinition,
	state: EnvironmentState,
	statuses: Statuses
): CanvasGuide {
	const { options, target } = targetOf(guide, row.serviceId, state);
	const facts = new Facts(ctx, state, statuses, target);
	const text = (value: string | ((facts: Facts) => string)) =>
		typeof value === 'string' ? value : value(facts);
	return {
		id: row.id,
		guide: guide.id,
		title: guide.title,
		docs: guide.docs,
		position: { x: row.positionX, y: row.positionY },
		service: guide.about
			? {
					id: target?.service.id ?? null,
					options: options.map((svc) => ({ id: svc.service.id, name: svc.service.name }))
				}
			: null,
		steps: guide.steps.map((step) => {
			const ticked = row.ticked.includes(step.id);
			return {
				id: step.id,
				title: step.title,
				body: text(step.body),
				done: ticked || !!step.done?.(facts),
				automatic: !!step.done,
				optional: !!step.optional,
				ticked,
				action: step.action ?? null
			};
		}),
		finish: text(guide.finish)
	};
}

/** The guides on an environment's canvas. One this version doesn't have is left out. */
export function onCanvas(
	ctx: Ctx,
	env: Environment,
	state: EnvironmentState,
	statuses: Statuses
): CanvasGuide[] {
	return ctx.db
		.select()
		.from(canvasGuide)
		.where(eq(canvasGuide.environmentId, env.id))
		.orderBy(asc(canvasGuide.createdAt), asc(canvasGuide.id))
		.all()
		.flatMap((row) => {
			const guide = find(row.guide);
			return guide ? [toDto(ctx, row, guide, state, statuses)] : [];
		});
}

function requireGuide(ctx: Ctx, environmentId: string, id: string) {
	const env = requireEnvironment(ctx, environmentId);
	const row = ctx.db
		.select()
		.from(canvasGuide)
		.where(and(eq(canvasGuide.id, id), eq(canvasGuide.environmentId, env.id)))
		.get();
	const guide = row && find(row.guide);
	if (!row || !guide) throw notFound('Guide');
	return { env, row, guide };
}

/** Beside what's on the canvas already: left of it all, level with the top. */
function freeSpot(state: EnvironmentState, guides: Row[]) {
	const taken = [
		...state.services.map(({ service }) => ({ x: service.positionX, y: service.positionY })),
		...guides.map((row) => ({ x: row.positionX, y: row.positionY }))
	];
	if (!taken.length) return { x: 0, y: 0 };
	return {
		x: Math.min(...taken.map((spot) => spot.x)) - WIDTH,
		y: Math.min(...taken.map((spot) => spot.y))
	};
}

/** Puts a guide on the canvas; each is there once, so asking again returns it. */
export function add(ctx: Ctx, environmentId: string, input: AddGuide): CanvasGuide {
	const env = requireEnvironment(ctx, environmentId);
	const guide = find(input.guide);
	if (!guide) throw notFound('Guide');
	if (input.serviceId && requireService(ctx, input.serviceId).projectId !== env.projectId)
		throw notFound('Service');

	const { state, statuses } = load(ctx, env);
	const there = ctx.db
		.select()
		.from(canvasGuide)
		.where(eq(canvasGuide.environmentId, env.id))
		.all();
	const existing = there.find((row) => row.guide === guide.id);
	if (existing) return toDto(ctx, existing, guide, state, statuses);

	const position = input.position ?? freeSpot(state, there);
	const { options } = targetOf(guide, null, state);
	const row = ctx.db
		.insert(canvasGuide)
		.values({
			id: newId('guide'),
			environmentId: env.id,
			guide: guide.id,
			serviceId: options.find((svc) => svc.service.id === input.serviceId)?.service.id ?? null,
			positionX: position.x,
			positionY: position.y,
			ticked: []
		})
		.returning()
		.get();
	publish({ type: 'guides', projectId: env.projectId, environmentId: env.id });
	return toDto(ctx, row, guide, state, statuses);
}

export function update(
	ctx: Ctx,
	environmentId: string,
	id: string,
	patch: UpdateGuide
): CanvasGuide {
	const { env, row, guide } = requireGuide(ctx, environmentId, id);
	const { state, statuses } = load(ctx, env);
	let { serviceId, ticked } = row;

	if (patch.serviceId && patch.serviceId !== targetOf(guide, serviceId, state).target?.service.id) {
		if (!targetOf(guide, null, state).options.some((s) => s.service.id === patch.serviceId))
			throw new AppError('bad_request', 'This guide can’t be about that service');
		// what was ticked was about the other one
		ticked = [];
	}
	serviceId = patch.serviceId ?? serviceId;

	if (patch.step) {
		const step = guide.steps.find((s) => s.id === patch.step!.id);
		if (!step) throw notFound('Step');
		if (step.done && !step.optional)
			throw new AppError('bad_request', 'Tramline ticks this step itself, once it’s done');
		ticked = ticked.filter((s) => s !== step.id);
		if (patch.step.ticked) ticked = [...ticked, step.id];
	}

	const updated = ctx.db
		.update(canvasGuide)
		.set({
			serviceId,
			ticked,
			positionX: patch.position?.x ?? row.positionX,
			positionY: patch.position?.y ?? row.positionY
		})
		.where(eq(canvasGuide.id, row.id))
		.returning()
		.get()!;
	publish({ type: 'guides', projectId: env.projectId, environmentId: env.id });
	return toDto(ctx, updated, guide, state, statuses);
}

export function remove(ctx: Ctx, environmentId: string, id: string) {
	const { env, row } = requireGuide(ctx, environmentId, id);
	ctx.db.delete(canvasGuide).where(eq(canvasGuide.id, row.id)).run();
	publish({ type: 'guides', projectId: env.projectId, environmentId: env.id });
}
