import type { StoragePrices } from '@tramline/adapter-sdk';
import { EGRESS_PER_GB } from './pricing';

/**
 * S3 Standard, first 50 TB a month, US dollars per GB-month (AWS's GB is
 * 2^30 bytes), by region: from the AWS Price List bulk files
 * (`offers/v1.0/aws/AmazonS3/current/<region>/index.json`, the Storage
 * product with volume type Standard), checked 2026-12-10. Traffic out is
 * EC2's internet rate (`EGRESS_PER_GB`), which S3 shares; the first 100 GB a
 * month across the account is free, which isn't counted here.
 */
export const S3_STANDARD_PER_GB: Record<string, number> = {
	'us-east-1': 0.023,
	'us-east-2': 0.023,
	'us-west-1': 0.026,
	'us-west-2': 0.023,
	'ca-central-1': 0.025,
	'eu-west-1': 0.023,
	'eu-west-2': 0.024,
	'eu-west-3': 0.024,
	'eu-north-1': 0.023,
	'eu-south-1': 0.024,
	'eu-central-1': 0.0245,
	'eu-central-2': 0.02695,
	'ap-south-1': 0.025,
	'ap-southeast-1': 0.025,
	'ap-southeast-2': 0.025,
	'ap-northeast-1': 0.025,
	'ap-northeast-2': 0.025,
	'ap-northeast-3': 0.025,
	'ap-east-1': 0.025,
	'me-central-1': 0.025,
	'af-south-1': 0.0274,
	'sa-east-1': 0.0405
};
export const S3_PRICES_SOURCE = 'https://aws.amazon.com/s3/pricing/';

/** What an S3 bucket in the region costs; a region not in the table is priced as us-east-1, as an estimate. */
export function s3Prices(region: string): StoragePrices {
	const listed = S3_STANDARD_PER_GB[region];
	return {
		unit: 'GiB',
		storedPerUnitMonth: listed ?? S3_STANDARD_PER_GB['us-east-1']!,
		egressPerUnit: EGRESS_PER_GB,
		...(listed === undefined && { estimate: true }),
		source: S3_PRICES_SOURCE
	};
}
