import type { CanvasService } from '@tramline/contracts';
import { and, eq, inArray } from 'drizzle-orm';
import {
	backup,
	backupStorage,
	customDomain,
	drill,
	githubInstallation,
	node,
	volume
} from '../db/schema';
import type { Ctx } from '../domain/context';
import { certificateOf } from '../domain/domains';
import { referencedServices } from '../domain/resolve';
import type { EnvironmentState, ServiceState } from '../domain/state';

/** What guides check their steps against. Read only when a step asks. */
export class Facts {
	constructor(
		private ctx: Ctx,
		readonly state: EnvironmentState,
		private statuses: Map<string, CanvasService['status']>,
		/** The service the guide is about, once there is one. */
		readonly target: ServiceState | null
	) {}

	about(target: ServiceState | null) {
		return new Facts(this.ctx, this.state, this.statuses, target);
	}

	running(svc: ServiceState | null) {
		return !!svc && this.statuses.get(svc.service.id) === 'active';
	}

	get databases() {
		return this.state.services.filter((svc) => svc.service.kind === 'database');
	}

	/** The database `svc` reads its address from: once deployed, or counting staged changes. */
	databaseOf(svc: ServiceState | null, { deployed = false } = {}) {
		if (!svc) return null;
		const variables = deployed ? svc.appliedVariables : svc.effectiveVariables;
		const names = referencedServices(variables, svc.service.name);
		return this.databases.find((db) => names.has(db.service.name)) ?? null;
	}

	get githubConnected() {
		return !!this.ctx.db
			.select({ id: githubInstallation.id })
			.from(githubInstallation)
			.where(eq(githubInstallation.organizationId, this.ctx.organizationId))
			.get();
	}

	/** The machine the guide's service was put on, by someone's choice. */
	get machine() {
		const id = this.target?.effective.deploy.node;
		return id ? (this.ctx.db.select().from(node).where(eq(node.id, id)).get() ?? null) : null;
	}

	/** The machine its public ports open on: another one, or its own. */
	get front() {
		const id = this.target?.effective.networking.publicPortsNode;
		if (!id) return this.machine;
		return this.ctx.db.select().from(node).where(eq(node.id, id)).get() ?? null;
	}

	/** Its ports open on another machine than the one it runs on. */
	get forwarded() {
		return this.front?.id !== this.machine?.id;
	}

	/** The certificate its service was given, or is waiting for. */
	get certificate() {
		return this.target
			? certificateOf(this.ctx.db, this.target.service.id, this.state.environment.id)
			: null;
	}

	/** The guide's service's own domains, not the address Tramline makes to open a private one. */
	get domains() {
		if (!this.target) return [];
		return this.ctx.db
			.select({ hostname: customDomain.hostname, status: customDomain.status })
			.from(customDomain)
			.where(
				and(
					eq(customDomain.serviceId, this.target.service.id),
					eq(customDomain.environmentId, this.state.environment.id),
					eq(customDomain.private, false)
				)
			)
			.all();
	}

	get backupStorage() {
		return !!this.ctx.db
			.select({ id: backupStorage.organizationId })
			.from(backupStorage)
			.where(eq(backupStorage.organizationId, this.ctx.organizationId))
			.get();
	}

	get volume() {
		if (!this.target) return null;
		return (
			this.ctx.db
				.select()
				.from(volume)
				.where(
					and(
						eq(volume.serviceId, this.target.service.id),
						eq(volume.environmentId, this.state.environment.id)
					)
				)
				.get() ?? null
		);
	}

	private get goodBackups() {
		const vol = this.volume;
		if (!vol) return [];
		return this.ctx.db
			.select({ id: backup.id })
			.from(backup)
			.where(and(eq(backup.volumeId, vol.id), eq(backup.status, 'succeeded')))
			.all()
			.map((row) => row.id);
	}

	get backedUp() {
		return this.goodBackups.length > 0;
	}

	/** A backup of it has been restored somewhere temporary, and checked. */
	get drilled() {
		const ids = this.goodBackups;
		if (!ids.length) return false;
		return !!this.ctx.db
			.select({ id: drill.id })
			.from(drill)
			.where(and(inArray(drill.backupId, ids), eq(drill.status, 'succeeded')))
			.get();
	}
}
