import { getRequestEvent } from '$app/server';
import {
	GITHUB_CLIENT_ID,
	GITHUB_CLIENT_SECRET,
	TRAMLINE_AUTH_RATE_LIMIT,
	TRAMLINE_SECRET_KEY,
	TRAMLINE_URL
} from '$app/env/private';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { sveltekitCookies } from 'better-auth/svelte-kit';
import { organization, twoFactor } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { BY_INVITATION, inviteFrom, refusal } from './auth-guard';
import { db, schema } from './db';
import { claimForSignup, completeClaim, findInvite, redeem, signupAllowed } from './domain/invites';
import { settings } from './settings.server';

type ClaimedInvite = NonNullable<ReturnType<typeof claimForSignup>>;
const claimedByContext = new WeakMap<object, ClaimedInvite>();

export const githubAuthEnabled = Boolean(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET);

export const auth = betterAuth({
	appName: 'Tramline',
	baseURL: TRAMLINE_URL,
	secret: TRAMLINE_SECRET_KEY,
	database: drizzleAdapter(db, { provider: 'sqlite', schema }),
	emailAndPassword: { enabled: true },
	// on unless TRAMLINE_AUTH_RATE_LIMIT=false (the e2e suite), whatever NODE_ENV says
	rateLimit: { enabled: TRAMLINE_AUTH_RATE_LIMIT },
	advanced: {
		// server.js works out the client's address, believing X-Forwarded-For only from a trusted
		// proxy, and passes it on in this header: limits can't be dodged by sending a fresh one
		ipAddress: { ipAddressHeaders: ['x-tramline-client-ip'] }
	},
	socialProviders: githubAuthEnabled
		? { github: { clientId: GITHUB_CLIENT_ID!, clientSecret: GITHUB_CLIENT_SECRET! } }
		: {},
	// an account signs in one way: with GitHub linked to one that has a password, GitHub's sign-in
	// would skip its two-factor code
	account: { accountLinking: { enabled: false } },
	hooks: {
		before: createAuthMiddleware(async (ctx) => {
			const refused = refusal(db, settings, ctx.path, ctx.headers ?? ctx.request?.headers);
			if (refused) throw new APIError(refused.status, { message: refused.message });
		})
	},
	databaseHooks: {
		user: {
			create: {
				// sign-up by invitation: email and GitHub alike need an invite cookie once the install
				// has an admin (unless TRAMLINE_SIGNUP=open). Claim atomically so concurrent sign-ups
				// cannot reuse a single-use invite token.
				before: async (pending, context) => {
					const token = inviteFrom(context?.headers ?? context?.request?.headers);
					const claimed = claimForSignup(db, token, pending.email);
					if (claimed && context) {
						claimedByContext.set(context, claimed);
						return;
					}
					if (!signupAllowed(db, settings, null)) {
						throw new APIError('FORBIDDEN', { message: BY_INVITATION });
					}
				},
				// an invited person joins the organization that invited them
				after: async (created, context) => {
					const claimed = context ? claimedByContext.get(context) : undefined;
					if (claimed) {
						claimedByContext.delete(context!);
						completeClaim(db, claimed, created.id);
						return;
					}
					const token = inviteFrom(context?.headers ?? context?.request?.headers);
					if (token && findInvite(db, token)) redeem(db, token, created.id);
				}
			}
		}
	},
	plugins: [
		organization(),
		// TOTP with backup codes; the secret is encrypted by better-auth with TRAMLINE_SECRET_KEY
		twoFactor({ issuer: 'Tramline' }),
		// WebAuthn credentials are tied to this install's hostname
		passkey({
			rpID: new URL(TRAMLINE_URL ?? 'http://localhost').hostname,
			rpName: 'Tramline',
			origin: TRAMLINE_URL ? new URL(TRAMLINE_URL).origin : undefined
		}),
		// must be last so cookies set by server-side auth.api calls reach the response
		sveltekitCookies(getRequestEvent)
	]
});

export type Session = typeof auth.$Infer.Session;
