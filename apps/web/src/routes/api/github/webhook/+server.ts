import { errorResponse, secrets } from '#lib/server/api/handler.js';
import { AppError } from '#lib/server/api/errors.js';
import { db, schema } from '#lib/server/db/index.js';
import { verifySignature } from '#lib/server/github/api.js';
import { evictInstallationTokens, loadApp } from '#lib/server/github/app.js';
import { claimDelivery, isStale, releaseDelivery } from '#lib/server/github/deliveries.js';
import { handlePush } from '#lib/server/github/push.js';
import { handlePullRequest } from '#lib/server/domain/previews.js';
import { settings } from '#lib/server/settings.server.js';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { RequestHandler } from './$types';

const PushWebhook = z.object({
	ref: z.string(),
	after: z.string(),
	deleted: z.boolean().optional(),
	repository: z.object({
		full_name: z.string(),
		/** When this push was, in seconds. */
		pushed_at: z.union([z.number(), z.string()]).nullish()
	}),
	installation: z.object({ id: z.union([z.number(), z.string()]) }).optional(),
	commits: z
		.array(
			z.object({
				added: z.array(z.string()).optional(),
				modified: z.array(z.string()).optional(),
				removed: z.array(z.string()).optional()
			})
		)
		.optional(),
	pusher: z.object({ name: z.string().optional() }).optional()
});

const PullRequestWebhook = z.object({
	action: z.string(),
	number: z.number().int().positive(),
	pull_request: z.object({
		// shown as a link, so only ever one to GitHub
		html_url: z.string().regex(/^https:\/\/github\.com\//),
		updated_at: z.string().nullish(),
		head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
		base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) })
	}),
	installation: z.object({ id: z.union([z.number(), z.string()]) }).optional()
});

const InstallationWebhook = z.object({
	action: z.string(),
	installation: z.object({ id: z.union([z.number(), z.string()]) })
});

/** GitHub App webhooks. Every delivery must carry a valid HMAC signature. */
export const POST: RequestHandler = async ({ request }) => {
	let delivery: string | null = null;
	try {
		const body = await request.text();
		const app = loadApp(db, secrets);
		if (
			!app ||
			!verifySignature(app.webhookSecret, body, request.headers.get('x-hub-signature-256'))
		) {
			throw new AppError('unauthenticated', 'Invalid webhook signature');
		}
		delivery = claimDelivery(db, body);
		if (!delivery) return new Response(null, { status: 204 });
		let payload: unknown;
		try {
			payload = JSON.parse(body);
		} catch {
			throw new AppError('bad_request', 'Webhook body must be valid JSON');
		}
		switch (request.headers.get('x-github-event')) {
			case 'push': {
				const parsed = PushWebhook.safeParse(payload);
				if (!parsed.success) throw new AppError('bad_request', 'Malformed push webhook payload');
				if (isStale(parsed.data.repository.pushed_at)) return new Response(null, { status: 204 });
				return Response.json(
					{ deployments: handlePush(db, secrets, settings, parsed.data) },
					{ status: 202 }
				);
			}
			case 'pull_request': {
				const parsed = PullRequestWebhook.safeParse(payload);
				if (!parsed.success)
					throw new AppError('bad_request', 'Malformed pull_request webhook payload');
				if (isStale(parsed.data.pull_request.updated_at)) {
					return new Response(null, { status: 204 });
				}
				return Response.json(
					{ previews: handlePullRequest(db, secrets, settings, parsed.data) },
					{ status: 202 }
				);
			}
			case 'installation': {
				const parsed = InstallationWebhook.safeParse(payload);
				if (!parsed.success)
					throw new AppError('bad_request', 'Malformed installation webhook payload');
				if (parsed.data.action === 'deleted') {
					const id = String(parsed.data.installation.id);
					db.delete(schema.githubInstallation).where(eq(schema.githubInstallation.id, id)).run();
					evictInstallationTokens(id);
				}
				return new Response(null, { status: 204 });
			}
			default:
				return new Response(null, { status: 204 });
		}
	} catch (error) {
		if (delivery) releaseDelivery(db, delivery);
		return errorResponse(error);
	}
};
