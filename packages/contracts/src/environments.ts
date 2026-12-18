import { z } from 'zod';
import { EntityId } from './ids';

export const Environment = z.object({
	id: z.string(),
	projectId: z.string(),
	name: z.string(),
	/** Set on a pull request preview, which is deleted when the pull request closes. */
	pullRequest: z
		.object({ repo: z.string(), number: z.number().int(), branch: z.string(), url: z.string() })
		.nullable(),
	createdAt: z.iso.datetime()
});

export type Environment = z.infer<typeof Environment>;

const name = z
	.string()
	.trim()
	.toLowerCase()
	.regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'Use lowercase letters, numbers and dashes');

export const CreateEnvironment = z
	.object({
		projectId: EntityId,
		name,
		/** Duplicate this environment: its config and variables (databases get new credentials). */
		copyFrom: EntityId.optional()
	})
	.strict();
export type CreateEnvironment = z.infer<typeof CreateEnvironment>;

export const UpdateEnvironment = z.object({ name }).strict();
export type UpdateEnvironment = z.infer<typeof UpdateEnvironment>;

/** The most previews a project can run at once. */
export const MAX_PREVIEWS = 20;

/** A project's pull request previews; null while they're off. */
export const PreviewSettings = z
	.object({
		/** The environment each preview copies; it must deploy a repository branch. */
		baseEnvironmentId: z.string(),
		maxPreviews: z.number().int(),
		/** Who turned previews on: webhooks deploy previews as them. */
		enabledBy: z.object({ id: z.string(), name: z.string() }),
		createdAt: z.iso.datetime()
	})
	.nullable();
export type PreviewSettings = z.infer<typeof PreviewSettings>;

export const UpdatePreviewSettings = z
	.object({
		baseEnvironmentId: EntityId,
		maxPreviews: z.number().int().min(1).max(MAX_PREVIEWS).default(5)
	})
	.strict();
export type UpdatePreviewSettings = z.input<typeof UpdatePreviewSettings>;
