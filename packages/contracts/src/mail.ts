import { z } from 'zod';

/** An email address the mail server takes: the same rule its start script has. */
export const MailAddress = z
	.string()
	.trim()
	.toLowerCase()
	.max(254)
	.regex(/^[a-z0-9._-]{1,64}@([a-z0-9-]+\.)+[a-z0-9-]+$/, 'Enter an address like ann@example.com');

/** Passwords go to mail apps as typed, so nothing in them may be lost on the way. */
const MailPassword = z
	.string()
	.min(10, 'Use at least 10 characters')
	.max(128)
	.regex(/^[\x21-\x7e]+$/, 'Use letters, numbers and symbols, without spaces or accents')
	.refine((value) => !value.includes('${{'), "It can't contain ${{");

/** The mailboxes and aliases of a mail server, as its next deploy will have them. */
export const MailSettings = z.object({
	/** What mail apps connect to. */
	hostname: z.string().nullable(),
	/** The webmail's address, once it has one. */
	webmail: z.string().nullable(),
	mailboxes: z.array(
		z.object({
			address: z.string(),
			/** It gets mail for postmaster@ and abuse@, where nobody else does. */
			postmaster: z.boolean(),
			/** How it differs from what's deployed. */
			staged: z.enum(['added', 'password', 'removed']).nullable()
		})
	),
	aliases: z.array(z.object({ from: z.string(), to: z.array(z.string()) })),
	/** The aliases differ from what's deployed. */
	aliasesStaged: z.boolean(),
	/** Variables meant as mailboxes that the server will skip, as they aren't an address and a password. */
	unreadable: z.array(z.string())
});
export type MailSettings = z.infer<typeof MailSettings>;

/** One change to a mail server's mailboxes, staged like any other variable. */
export const ChangeMail = z.discriminatedUnion('action', [
	/** Without a password, one is generated. */
	z
		.object({
			action: z.literal('add'),
			address: MailAddress,
			password: MailPassword.optional()
		})
		.strict(),
	z
		.object({
			action: z.literal('password'),
			address: MailAddress,
			password: MailPassword.optional()
		})
		.strict(),
	z.object({ action: z.literal('remove'), address: MailAddress }).strict(),
	/** Who gets an alias's mail, in place of who did; nobody removes it. */
	z
		.object({
			action: z.literal('alias'),
			from: MailAddress,
			to: z.array(MailAddress).max(50, 'At most 50 people')
		})
		.strict()
]);
export type ChangeMail = z.input<typeof ChangeMail>;

export const ChangedMail = MailSettings.extend({
	/** A password that was generated: only ever given here. */
	password: z.string().nullable()
});
export type ChangedMail = z.infer<typeof ChangedMail>;
