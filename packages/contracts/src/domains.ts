import { z } from 'zod';
import { EntityId } from './ids';

/** A hostname: lowercase labels of letters, digits and hyphens, with a dot. */
export const Hostname = z
	.string()
	.trim()
	.toLowerCase()
	.transform((value) => value.replace(/\.$/, ''))
	.pipe(
		z
			.string()
			.max(253)
			.regex(
				/^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/,
				'Enter a domain like app.example.com'
			)
			.refine((value) => !/^\d+(\.\d+){3}$/.test(value), 'Use a domain name, not an IP address')
	);

/**
 * A domain of the user's that serves a service. Ownership is proven with a
 * TXT record before any traffic is routed to it.
 */
export const CustomDomainRoute = z.enum(['direct', 'tunnel']);
export type CustomDomainRoute = z.infer<typeof CustomDomainRoute>;

export const CustomDomain = z.object({
	id: z.string(),
	serviceId: z.string(),
	environmentId: z.string(),
	hostname: z.string(),
	status: z.enum(['pending', 'verified']),
	/** `tunnel`: served through the install's Cloudflare tunnel, with DNS Tramline made. */
	route: CustomDomainRoute,
	/** The TXT record that proves ownership. */
	verification: z.object({ name: z.string(), value: z.string() }),
	/** Where the CNAME should point: the service's generated domain, once it has one. */
	target: z.string().nullable(),
	/** Why the last check didn't verify it. */
	error: z.string().nullable(),
	checkedAt: z.iso.datetime().nullable(),
	verifiedAt: z.iso.datetime().nullable(),
	/** Set when its service is given its certificate: when that runs out, or null while it's awaited. */
	certificate: z
		.object({
			expiresAt: z.iso.datetime().nullable(),
			/** Where the service runs. The authority has to reach it there on port 80 or 443. */
			node: z.object({ name: z.string(), edge: z.boolean() })
		})
		.nullable()
});

export type CustomDomain = z.infer<typeof CustomDomain>;

export const AddCustomDomain = z
	.object({
		serviceId: EntityId,
		environmentId: EntityId,
		hostname: Hostname,
		route: CustomDomainRoute.default('direct')
	})
	.strict();

export type AddCustomDomain = z.input<typeof AddCustomDomain>;

export type CustomDomainQuery = { serviceId: string; environmentId: string };

/**
 * Opening a private service: its address with the caller's own access key
 * after `#`, which browsers never send anywhere. Good for `expiresAt`.
 */
export const OpenedService = z.object({
	url: z.string(),
	hostname: z.string(),
	expiresAt: z.iso.datetime()
});

export type OpenedService = z.infer<typeof OpenedService>;
