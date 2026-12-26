import { and, asc, inArray, isNotNull, isNull } from 'drizzle-orm';
import { adapterAccount, deployment, joinToken, node, nodePool } from '../db/schema';
import type { Ctx } from '../domain/context';
import { agentUrl, tunnelRow } from '../domain/public-access';
import { onNode } from '../nodes/placement';
import { isOnline } from '../nodes/registry';

type Machine = typeof node.$inferSelect;

/** Deployments that hold a place on a machine. */
const LIVE = ['building', 'deploying', 'active', 'crashed'] as const;

/** What the Nodes canvas's guides check their steps against. Read only when a step asks. */
export class NodesFacts {
	constructor(
		private ctx: Ctx,
		readonly machines: Machine[],
		/** The machine the guide is about, once there is one. */
		readonly target: Machine | null
	) {}

	static machines(ctx: Ctx) {
		return ctx.db.select().from(node).orderBy(asc(node.createdAt), asc(node.id)).all();
	}

	/** Machines can join over the internet. */
	get publicAddress() {
		return !!agentUrl(this.ctx.db, this.ctx.settings)?.startsWith('https://');
	}

	get tunnel() {
		return !!tunnelRow(this.ctx.db);
	}

	/** Every machine but the one Tramline runs on. */
	get others() {
		return this.machines.filter((m) => m.name !== 'local');
	}

	online(machine: Machine) {
		return isOnline(machine);
	}

	/** The connected accounts, all of them or one provider's. */
	accounts(adapter?: string) {
		return this.ctx.db
			.select({ id: adapterAccount.id, adapter: adapterAccount.adapter })
			.from(adapterAccount)
			.all()
			.filter((account) => !adapter || account.adapter === adapter);
	}

	/** Machines a provider made, or is making, for Tramline. */
	made(adapter: string) {
		const accounts = this.accounts(adapter).map((account) => account.id);
		if (!accounts.length) return { machines: [], pending: false };
		return {
			machines: this.others.filter((m) => accounts.includes(m.adapterAccountId ?? '')),
			pending: !!this.ctx.db
				.select({ id: joinToken.id })
				.from(joinToken)
				.where(
					and(
						inArray(joinToken.adapterAccountId, accounts),
						isNotNull(joinToken.providerNodeId),
						isNull(joinToken.usedAt)
					)
				)
				.get()
		};
	}

	get hasPool() {
		return !!this.ctx.db.select({ id: nodePool.id }).from(nodePool).get();
	}

	/** Nothing runs on the machine, or is on its way there. */
	empty(machine: Machine) {
		return !this.ctx.db
			.select({ id: deployment.id })
			.from(deployment)
			.where(and(onNode(machine.id), inArray(deployment.status, [...LIVE])))
			.get();
	}
}
