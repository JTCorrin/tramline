import type { DbOrTx } from './db/client';
import { INVITE_COOKIE, signupAllowed } from './domain/invites';
import type { PlatformSettings } from './settings';

/** The invite token from the cookie set when someone accepted an invite signed out. */
export function inviteFrom(headers: Headers | null | undefined) {
	const cookie = headers?.get('cookie') ?? '';
	const match = cookie.match(new RegExp(`(?:^|;\\s*)${INVITE_COOKIE}=([^;]+)`));
	if (!match) return null;
	try {
		return decodeURIComponent(match[1]!);
	} catch {
		return null;
	}
}

export const BY_INVITATION =
	'Sign-up on this Tramline is by invitation. Ask an organization owner for a link.';

/**
 * What of better-auth's organization API the dashboard uses. The rest
 * (members, roles, invitations, deleting an organization) goes through
 * Tramline's own API, which checks who may do it, cleans up and keeps an
 * audit log, so it isn't offered here as well.
 */
const ORGANIZATION_PATHS = new Set(['/organization/create', '/organization/set-active']);

/** Why better-auth shouldn't answer a request at all, or null when it may. */
export function refusal(
	db: DbOrTx,
	settings: Pick<PlatformSettings, 'signup'>,
	path: string | undefined,
	headers: Headers | null | undefined
): { status: 'FORBIDDEN' | 'NOT_FOUND'; message: string } | null {
	if (path?.startsWith('/organization/') && !ORGANIZATION_PATHS.has(path)) {
		return { status: 'NOT_FOUND', message: 'Not found' };
	}
	// before better-auth looks the address up: its answer would say who has an account here
	if (path === '/sign-up/email' && !signupAllowed(db, settings, inviteFrom(headers))) {
		return { status: 'FORBIDDEN', message: BY_INVITATION };
	}
	return null;
}
