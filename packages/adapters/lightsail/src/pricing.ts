import { cappedHourly } from '@tramline/adapter-sdk';

/**
 * What Lightsail sizes cost. The API gives a bundle's monthly price in US
 * dollars and the traffic it includes; the rest is from AWS's published
 * pages, checked 2026-12-06.
 */

/**
 * Lightsail bills "the fixed hourly price, up to the maximum monthly plan
 * cost", and publishes the $5 plan at $0.0067 an hour: the monthly price
 * over 744 hours (31 days). The API has no hourly rate, so it's worked out
 * the same way, and capped at the monthly price over 730 hours as with
 * every provider that bills like this.
 * Source: https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-frequently-asked-questions-faq-billing-and-account-management.html
 */
export const HOURS_IN_LONGEST_MONTH = 744;

export function hourlyPrice(monthly: number | null | undefined): number | null {
	if (typeof monthly !== 'number' || !Number.isFinite(monthly) || monthly < 0) return null;
	const hourly = cappedHourly(monthly / HOURS_IN_LONGEST_MONTH, monthly);
	return hourly === null ? null : Math.round(hourly * 1e6) / 1e6;
}

/**
 * USD per GB of traffic out to the internet past a plan's allowance, per
 * region. Unlisted regions are unknown (null) rather than guessed.
 * Source: "What types of data transfer do I get charged for with instances?",
 * https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-faq-data-transfer-allowance.html
 *
 * The allowance itself is the bundle's `transferPerMonthInGb` from
 * GetBundles, which already reflects the regions that include half as much
 * (Mumbai, Sydney, Jakarta, Malaysia, Hong Kong and São Paulo). Lightsail
 * counts traffic in and out against it, and pools it across instances of
 * the same bundle in a region.
 */
export const EGRESS_PER_GB: Record<string, number> = {
	'us-east-1': 0.09,
	'us-east-2': 0.09,
	'us-west-2': 0.09,
	'ca-central-1': 0.09,
	'eu-central-1': 0.09,
	'eu-west-1': 0.09,
	'eu-west-2': 0.09,
	'eu-west-3': 0.09,
	'eu-north-1': 0.09,
	'eu-south-2': 0.12,
	'ap-east-1': 0.09,
	'ap-south-1': 0.13,
	'ap-northeast-1': 0.14,
	'ap-northeast-2': 0.13,
	'ap-southeast-1': 0.12,
	'ap-southeast-2': 0.17,
	'ap-southeast-3': 0.132,
	'ap-southeast-5': 0.108,
	'sa-east-1': 0.15
};

export const egressPerGb = (region: string) => EGRESS_PER_GB[region] ?? null;
