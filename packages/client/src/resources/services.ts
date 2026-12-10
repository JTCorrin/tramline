import type {
	BucketInfo,
	CreateService,
	Deployment,
	OpenedService,
	Service,
	ServiceConfigPatch,
	ServiceConfigView,
	UpdateService
} from '@tramline/contracts';
import { seg, type Http } from '../http';
import { defineResource } from '../resource';

const base = defineResource<Service, CreateService, UpdateService, { projectId: string }>(
	'/services'
);

export const services = (http: Http) => ({
	...base(http),
	/**
	 * Deletes a service everywhere. A bucket with objects in it needs its name
	 * as `confirm`, as deleting it deletes them.
	 */
	remove: (id: string, options: { confirm?: string } = {}) =>
		http.delete<void>(
			`/services/${seg(id)}${options.confirm ? `?confirm=${encodeURIComponent(options.confirm)}` : ''}`
		),
	/** A bucket service's bucket in an environment: where it is, its keys, what it holds. */
	bucket: (id: string, environmentId: string) =>
		http.get<BucketInfo>(`/services/${seg(id)}/bucket`, { environmentId }),
	config: (id: string, environmentId: string) =>
		http.get<ServiceConfigView>(`/services/${seg(id)}/config`, { environmentId }),
	/** Deploys the service as deployed now, optionally at a commit (for CI). */
	deploy: (id: string, input: { environmentId: string; commit?: string | null }) =>
		http.post<Deployment>(`/services/${seg(id)}/deploy`, input),
	/**
	 * Opens a private service for the person signed in: its address, with a key of
	 * their own after `#` (sessions only, not API tokens).
	 */
	open: (id: string, environmentId: string) =>
		http.post<OpenedService>(`/services/${seg(id)}/open`, { environmentId }),
	/** Stages a config change; it applies on the environment's next deploy. */
	stageConfig: (id: string, environmentId: string, patch: ServiceConfigPatch) =>
		http.patch<ServiceConfigView>(
			`/services/${seg(id)}/config?environmentId=${encodeURIComponent(environmentId)}`,
			patch
		)
});
