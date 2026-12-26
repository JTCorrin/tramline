import { describe, expect, it } from 'vitest';
import { inviteFrom, refusal } from './auth-guard';
import * as invites from './domain/invites';
import { grantInstallAdmin, seedCtx } from './testing';
import { member } from './db/schema';
import { eq } from 'drizzle-orm';

const cookie = (value: string) => new Headers({ cookie: `a=b; tramline_invite=${value}; c=d` });

describe('reading the invite cookie', () => {
	it('finds it among others, and copes without one', () => {
		expect(inviteFrom(cookie('tlinv_x%2Dy'))).toBe('tlinv_x-y');
		expect(inviteFrom(cookie('%E0%A4%A'))).toBeNull();
		expect(inviteFrom(new Headers())).toBeNull();
		expect(inviteFrom(undefined)).toBeNull();
	});
});

describe('what better-auth is not asked', () => {
	const invited = { signup: 'invite' as const };

	it('leaves members and roles to the API that checks and records them', () => {
		const ctx = seedCtx();
		for (const path of ['invite-member', 'update-member-role', 'remove-member', 'delete', 'list']) {
			expect(refusal(ctx.db, invited, `/organization/${path}`, null)?.status, path).toBe(
				'NOT_FOUND'
			);
		}
		for (const path of ['/organization/create', '/organization/set-active', '/sign-in/email']) {
			expect(refusal(ctx.db, invited, path, null), path).toBeNull();
		}
		expect(refusal(ctx.db, invited, undefined, null)).toBeNull();
	});

	it('refuses a sign-up without an invite before looking the address up', () => {
		const ctx = seedCtx();
		const signUp = (headers?: Headers, signup: 'invite' | 'open' = 'invite') =>
			refusal(ctx.db, { signup }, '/sign-up/email', headers);
		// the first person in has nobody to invite them
		expect(signUp()).toBeNull();

		grantInstallAdmin(ctx);
		expect(signUp()?.status).toBe('FORBIDDEN');
		expect(signUp(cookie('tlinv_made-up'))?.status).toBe('FORBIDDEN');
		expect(signUp(undefined, 'open')).toBeNull();

		ctx.db.update(member).set({ role: 'owner' }).where(eq(member.userId, ctx.userId)).run();
		const { url } = invites.create(ctx, { role: 'member' }, 'https://tramline.example.com');
		expect(signUp(cookie(url.split('/').at(-1)!))).toBeNull();
	});
});
