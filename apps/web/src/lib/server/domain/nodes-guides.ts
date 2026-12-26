import type {
	AddNodesGuide,
	GuideSummary,
	NodesGuide,
	UpdateNodesGuide
} from '@tramline/contracts';
import { asc, eq } from 'drizzle-orm';
import { AppError, notFound } from '../api/errors';
import { nodesGuide } from '../db/schema';
import { NodesFacts } from '../guides/nodes-facts';
import { NODES_GUIDES, type NodesGuideDefinition } from '../guides/nodes-guides';
import { say, tick, toSteps } from '../guides/steps';
import { newId } from '../ids';
import { requireInstallAdmin } from './admins';
import type { Ctx } from './context';

/** Guides on the Nodes canvas: one set for the install, for its admins only. */

type Row = typeof nodesGuide.$inferSelect;
type Machines = NodesFacts['machines'];

const find = (id: string) => NODES_GUIDES.find((guide) => guide.id === id);
const requireAdmin = (ctx: Ctx) => requireInstallAdmin(ctx, 'use guides on the Nodes canvas');

export const summaries = (facts?: NodesFacts): GuideSummary[] =>
	NODES_GUIDES.map((guide) => ({
		id: guide.id,
		title: guide.title,
		summary: guide.summary,
		canvas: 'nodes',
		topic: guide.topic,
		keywords: guide.keywords,
		steps: guide.steps.length,
		docs: guide.docs,
		suggested: !!facts && guide.suggest(facts)
	}));

/** Every guide for the Nodes canvas, and which ones fit it now. */
export function list(ctx: Ctx): GuideSummary[] {
	requireAdmin(ctx);
	return summaries(new NodesFacts(ctx, NodesFacts.machines(ctx), null));
}

/** The machine a guide is about: the one chosen, or the only one there is. */
function targetOf(guide: NodesGuideDefinition, nodeId: string | null, machines: Machines) {
	if (!guide.machine) return null;
	const chosen = machines.find((m) => m.id === nodeId);
	return chosen ?? (machines.length === 1 ? machines[0]! : null);
}

function toDto(ctx: Ctx, row: Row, guide: NodesGuideDefinition, machines: Machines): NodesGuide {
	const target = targetOf(guide, row.nodeId, machines);
	const facts = new NodesFacts(ctx, machines, target);
	return {
		id: row.id,
		guide: guide.id,
		title: guide.title,
		docs: guide.docs,
		machine: guide.machine
			? { id: target?.id ?? null, options: machines.map((m) => ({ id: m.id, name: m.name })) }
			: null,
		steps: toSteps(guide.steps, facts, row.ticked),
		finish: say(guide.finish, facts)
	};
}

/** The guides on the canvas. One this version doesn't have is left out. */
export function onCanvas(ctx: Ctx): NodesGuide[] {
	requireAdmin(ctx);
	const rows = ctx.db
		.select()
		.from(nodesGuide)
		.orderBy(asc(nodesGuide.createdAt), asc(nodesGuide.id))
		.all();
	if (!rows.length) return [];
	const machines = NodesFacts.machines(ctx);
	return rows.flatMap((row) => {
		const guide = find(row.guide);
		return guide ? [toDto(ctx, row, guide, machines)] : [];
	});
}

/** Puts a guide on the canvas; each is there once, so asking again returns it. */
export function add(ctx: Ctx, input: AddNodesGuide): NodesGuide {
	requireAdmin(ctx);
	const guide = find(input.guide);
	if (!guide) throw notFound('Guide');
	const machines = NodesFacts.machines(ctx);
	const about = guide.machine ? (input.nodeId ?? null) : null;
	if (about && !machines.some((m) => m.id === about)) throw notFound('Node');
	const row = ctx.db
		.insert(nodesGuide)
		.values({ id: newId('guide'), guide: guide.id, nodeId: about, ticked: [] })
		.onConflictDoNothing()
		.returning()
		.get();
	const there =
		row ?? ctx.db.select().from(nodesGuide).where(eq(nodesGuide.guide, guide.id)).get()!;
	return toDto(ctx, there, guide, machines);
}

function requireGuide(ctx: Ctx, id: string) {
	requireAdmin(ctx);
	const row = ctx.db.select().from(nodesGuide).where(eq(nodesGuide.id, id)).get();
	const guide = row && find(row.guide);
	if (!row || !guide) throw notFound('Guide');
	return { row, guide };
}

export function update(ctx: Ctx, id: string, patch: UpdateNodesGuide): NodesGuide {
	const { row, guide } = requireGuide(ctx, id);
	const machines = NodesFacts.machines(ctx);
	let { nodeId, ticked } = row;

	if (patch.nodeId && patch.nodeId !== targetOf(guide, nodeId, machines)?.id) {
		if (!guide.machine) throw new AppError('bad_request', 'This guide isn’t about a machine');
		if (!machines.some((m) => m.id === patch.nodeId)) throw notFound('Node');
		// what was ticked was about the other one
		ticked = [];
	}
	nodeId = patch.nodeId ?? nodeId;
	if (patch.step) ticked = tick(guide.steps, ticked, patch.step);

	const updated = ctx.db
		.update(nodesGuide)
		.set({ nodeId, ticked })
		.where(eq(nodesGuide.id, row.id))
		.returning()
		.get()!;
	return toDto(ctx, updated, guide, machines);
}

export function remove(ctx: Ctx, id: string) {
	const { row } = requireGuide(ctx, id);
	ctx.db.delete(nodesGuide).where(eq(nodesGuide.id, row.id)).run();
}
