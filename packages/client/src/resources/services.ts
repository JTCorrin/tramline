import type {
	BucketInfo,
	BucketObjects,
	ChangeMail,
	ChangedMail,
	CreateService,
	DeleteBucketObjects,
	MailSettings,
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
	/** One page of a folder in a bucket (`prefix` ends in `/`, or is empty for the top). */
	objects: (
		id: string,
		environmentId: string,
		options: { prefix?: string; token?: string | null } = {}
	) =>
		http.get<BucketObjects>(`/services/${seg(id)}/bucket/objects`, {
			environmentId,
			prefix: options.prefix,
			token: options.token
		}),
	/** Puts an object of up to 8 MiB in a bucket. */
	uploadObject: (
		id: string,
		environmentId: string,
		key: string,
		body: Blob | Uint8Array,
		contentType = 'application/octet-stream'
	) =>
		http.upload<void>(`/services/${seg(id)}/bucket/objects`, body, contentType, {
			environmentId,
			key
		}),
	/** Deletes objects from a bucket, up to 100 at a time. */
	deleteObjects: (id: string, input: DeleteBucketObjects) =>
		http.delete<void>(`/services/${seg(id)}/bucket/objects`, input),
	/** Where a browser downloads an object (relative to the API's base URL). */
	objectDownloadPath: (id: string, environmentId: string, key: string) =>
		`/services/${seg(id)}/bucket/objects/download?${new URLSearchParams({ environmentId, key })}`,
	/** A mail server's mailboxes and aliases, as its next deploy will have them. */
	mail: (id: string, environmentId: string) =>
		http.get<MailSettings>(`/services/${seg(id)}/mail`, { environmentId }),
	/** Stages a change to them; a password it generates is only in this answer. */
	changeMail: (id: string, environmentId: string, change: ChangeMail) =>
		http.patch<ChangedMail>(
			`/services/${seg(id)}/mail?environmentId=${encodeURIComponent(environmentId)}`,
			change
		),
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
