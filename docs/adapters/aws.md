# Amazon Web Services

Tramline creates nodes as EC2 instances. Each instance boots Ubuntu, installs Docker, and enrolls itself through cloud-init. Removing the node terminates the instance, which deletes its disk.

You need three things: an account, an IAM user's access key with the policy below, and a Tramline URL the instances can reach. Buckets on AWS need a little more, described under [Buckets](#buckets-optional).

## Quick start

**You need:** an AWS account. A `t3.micro` is free-tier eligible.

**1. Create a policy.** Go to **IAM → Policies → Create policy → JSON**. Paste [this policy](#an-access-key) and name it `tramline-nodes`. It lets the key start and terminate only instances tagged `tramline=node`, and read AWS's price list and spot prices (without `pricing:GetProducts`, sizes show no price; without `ec2:DescribeSpotPriceHistory`, no spot price). For spot instances, the account also needs the `AWSServiceRoleForEC2Spot` role once ([how](#an-access-key)).

**2. Create a user and key.**

1. Go to **IAM → Users → Create user**, name it `tramline`, give it no console access, and attach `tramline-nodes`.
2. Open the user, then **Security credentials → Create access key → Application running outside AWS**.
3. Copy the **access key ID** and the **secret access key**. The secret is shown once.

**3. Let the instances reach Tramline.** Instances in a cloud join over the internet, so they need a public address for Tramline. [Give Tramline a public address](../public-access.md) covers both ways: a Cloudflare tunnel, or an address you already have.

**4. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Amazon Web Services**, and enter the key ID and secret. That's all you need:

- **Disk size** can stay at 20 GB.
- Leave **Open the mesh port** on. It lets your nodes reach each other over Tramline's encrypted WireGuard network (UDP 51820), and opens nothing else.

Click **Connect**, then **Test connection**.

**5. Add a node.** Click **+** (or **Add machine**) inside your AWS provider group on the canvas, name it, pick a region such as **us-east-1** and **t3.micro**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes up to a minute while the cloud creates it. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the console it appears under **EC2 → Instances** with the tag `tramline=node`.

**6. Clean up.** Click **Remove** on the node. Tramline terminates the instance, which deletes its disk. The security groups `tramline-mesh` and `tramline-edge` stay; they cost nothing.

**If it goes wrong**

- _"isn't authorized" (UnauthorizedOperation):_ the policy isn't attached to the user, or was changed.
- _Region not offered:_ only regions enabled for the account appear. Enable more under **Account → AWS Regions**.
- _vCPU limit exceeded:_ new accounts have a small quota. Pick a smaller size, or request more under **Service Quotas → Amazon EC2**.
- _No default VPC:_ recreate it under **VPC → Your VPCs → Actions → Create default VPC**.

## The account

- **Free tier:** `t3.micro` is free-tier eligible.
- **Default VPC:** Tramline uses each region's default VPC. Accounts have one unless it was deleted; recreate it under VPC → Your VPCs → Actions → Create default VPC.
- **Regions:** only the regions enabled for the account are offered. Enable more under Account → AWS Regions.
- **Quota:** new accounts have a small vCPU quota per region. Request more under Service Quotas → Amazon EC2 if a size is refused. Spot instances have a vCPU quota of their own, separate from the on-demand one ("All Standard (A, C, D, H, I, M, R, T, Z) Spot Instance Requests"), so a size that runs on demand can still be refused as spot.
- **Spot:** EC2 launches spot instances through a service-linked role, `AWSServiceRoleForEC2Spot`, which the API doesn't create. If the account has never launched a spot instance from the console, create it once before asking for spot nodes: `aws iam create-service-linked-role --aws-service-name spot.amazonaws.com`, or IAM → Roles → Create role → EC2 → EC2 - Spot Instances.

## An access key

1. Under IAM → Policies, create a policy from this JSON, e.g. `tramline-nodes`:

   ```json
   {
   	"Version": "2012-10-17",
   	"Statement": [
   		{
   			"Sid": "Read",
   			"Effect": "Allow",
   			"Action": [
   				"ec2:DescribeRegions",
   				"ec2:DescribeInstances",
   				"ec2:DescribeInstanceTypes",
   				"ec2:DescribeImages",
   				"ec2:DescribeVpcs",
   				"ec2:DescribeSubnets",
   				"ec2:DescribeSecurityGroups",
   				"ec2:DescribeSecurityGroupRules",
   				"ec2:DescribeSpotPriceHistory"
   			],
   			"Resource": "*"
   		},
   		{
   			"Sid": "RunOnlyTagged",
   			"Effect": "Allow",
   			"Action": "ec2:RunInstances",
   			"Resource": ["arn:aws:ec2:*:*:instance/*", "arn:aws:ec2:*:*:volume/*"],
   			"Condition": { "StringEquals": { "aws:RequestTag/tramline": "node" } }
   		},
   		{
   			"Sid": "RunWith",
   			"Effect": "Allow",
   			"Action": "ec2:RunInstances",
   			"Resource": [
   				"arn:aws:ec2:*::image/*",
   				"arn:aws:ec2:*:*:subnet/*",
   				"arn:aws:ec2:*:*:network-interface/*",
   				"arn:aws:ec2:*:*:security-group/*"
   			]
   		},
   		{
   			"Sid": "TagWhenCreating",
   			"Effect": "Allow",
   			"Action": "ec2:CreateTags",
   			"Resource": "*",
   			"Condition": {
   				"StringEquals": { "ec2:CreateAction": ["RunInstances", "CreateSecurityGroup"] }
   			}
   		},
   		{
   			"Sid": "TerminateOnlyTagged",
   			"Effect": "Allow",
   			"Action": "ec2:TerminateInstances",
   			"Resource": "arn:aws:ec2:*:*:instance/*",
   			"Condition": { "StringEquals": { "aws:ResourceTag/tramline": "node" } }
   		},
   		{
   			"Sid": "RestartOnlyTagged",
   			"Effect": "Allow",
   			"Action": ["ec2:RebootInstances", "ec2:StartInstances", "ec2:StopInstances"],
   			"Resource": "arn:aws:ec2:*:*:instance/*",
   			"Condition": { "StringEquals": { "aws:ResourceTag/tramline": "node" } }
   		},
   		{
   			"Sid": "Ports",
   			"Effect": "Allow",
   			"Action": ["ec2:CreateSecurityGroup", "ec2:AuthorizeSecurityGroupIngress"],
   			"Resource": "*"
   		},
   		{
   			"Sid": "PublicPorts",
   			"Effect": "Allow",
   			"Action": ["ec2:RevokeSecurityGroupIngress", "ec2:DeleteSecurityGroup"],
   			"Resource": "arn:aws:ec2:*:*:security-group/*",
   			"Condition": { "StringEquals": { "aws:ResourceTag/tramline": "ports" } }
   		},
   		{
   			"Sid": "EdgeOnlyTagged",
   			"Effect": "Allow",
   			"Action": "ec2:ModifyInstanceAttribute",
   			"Resource": "arn:aws:ec2:*:*:instance/*",
   			"Condition": { "StringEquals": { "aws:ResourceTag/tramline": "node" } }
   		},
   		{
   			"Sid": "EdgeGroups",
   			"Effect": "Allow",
   			"Action": "ec2:ModifyInstanceAttribute",
   			"Resource": "arn:aws:ec2:*:*:security-group/*"
   		},
   		{
   			"Sid": "Prices",
   			"Effect": "Allow",
   			"Action": "pricing:GetProducts",
   			"Resource": "*"
   		}
   	]
   }
   ```

   The conditions mean the key can only start instances tagged `tramline=node`, and only terminate those, so it can't touch your other instances even if it leaks. `Ports` creates the security groups below and their rules; leave it out and turn off "Open the mesh port" if you manage the security groups yourself. `RestartOnlyTagged` lets **Restart** on the Nodes page reboot (or start) instances tagged `tramline=node`, and **Change size** stop and start them, and no others; leave it out and restart or resize them in the EC2 console instead. Changing the type itself is `ec2:ModifyInstanceAttribute`, in `EdgeOnlyTagged`. `EdgeOnlyTagged` and `EdgeGroups` let the Edge switch change the security groups of instances tagged `tramline=node`, and no others; leave them out if no node of this account will be an edge node or run a service with public ports. `PublicPorts` lets Tramline remove rules from, and delete, the security groups it makes for services' public ports (tagged `tramline=ports`), and no others. It comes with `ec2:DescribeSecurityGroupRules` under `Read`. If your policy is from before Tramline opened public ports, add both. `Prices` reads AWS's public price list, and nothing in your account; without it everything still works, but sizes show their price as unknown. Likewise `ec2:DescribeSpotPriceHistory` only reads current spot prices; without it sizes show no spot price. Spot instances need nothing more: the same `RunInstances` statements cover them, since Tramline doesn't tag the spot request itself.

2. Under IAM → Users, create a user, e.g. `tramline`, with no console access, and attach the policy.
3. Open the user → Security credentials → Create access key → "Application running outside AWS". Copy both the access key ID and the secret; the secret is shown once.

Enter them under Nodes → Compute accounts → Amazon Web Services. Tramline stores the secret encrypted and never shows it again.

## Buckets (optional)

An AWS account can also hold buckets: pick it under **Where it lives** when adding a Bucket to a project. Each bucket is an S3 bucket named `tl-…`, and each service that references it gets a key of its own: an IAM user under the path `/tramline/` whose policy reaches that one bucket. Skip this section if you don't want buckets on AWS.

1. **The boundary.** Under IAM → Policies, create a policy named exactly `TramlineBucketKeyBoundary` from this JSON. Every user Tramline makes for a key must carry it as its permissions boundary, so no key can ever reach more than Tramline's own buckets:

   ```json
   {
   	"Version": "2012-10-17",
   	"Statement": [
   		{
   			"Effect": "Allow",
   			"Action": [
   				"s3:ListBucket",
   				"s3:GetBucketLocation",
   				"s3:ListBucketMultipartUploads",
   				"s3:GetObject",
   				"s3:PutObject",
   				"s3:DeleteObject",
   				"s3:AbortMultipartUpload",
   				"s3:ListMultipartUploadParts"
   			],
   			"Resource": ["arn:aws:s3:::tl-*", "arn:aws:s3:::tl-*/*"]
   		}
   	]
   }
   ```

2. **The adapter's key.** Add these statements to the `tramline-nodes` policy, with your 12-digit account ID in place of `ACCOUNT_ID`:

   ```json
   {
   	"Sid": "Buckets",
   	"Effect": "Allow",
   	"Action": [
   		"s3:CreateBucket",
   		"s3:PutBucketPublicAccessBlock",
   		"s3:PutBucketOwnershipControls",
   		"s3:PutEncryptionConfiguration",
   		"s3:PutBucketTagging",
   		"s3:ListBucket",
   		"s3:ListBucketVersions",
   		"s3:DeleteObject",
   		"s3:DeleteObjectVersion",
   		"s3:DeleteBucket"
   	],
   	"Resource": ["arn:aws:s3:::tl-*", "arn:aws:s3:::tl-*/*"]
   },
   {
   	"Sid": "KeyUsersOnlyBounded",
   	"Effect": "Allow",
   	"Action": ["iam:CreateUser", "iam:PutUserPolicy", "iam:DeleteUserPolicy"],
   	"Resource": "arn:aws:iam::ACCOUNT_ID:user/tramline/*",
   	"Condition": {
   		"StringEquals": {
   			"iam:PermissionsBoundary": "arn:aws:iam::ACCOUNT_ID:policy/TramlineBucketKeyBoundary"
   		}
   	}
   },
   {
   	"Sid": "KeyUsers",
   	"Effect": "Allow",
   	"Action": [
   		"iam:TagUser",
   		"iam:CreateAccessKey",
   		"iam:ListAccessKeys",
   		"iam:DeleteAccessKey",
   		"iam:DeleteUser"
   	],
   	"Resource": "arn:aws:iam::ACCOUNT_ID:user/tramline/*"
   },
   {
   	"Sid": "BucketSizes",
   	"Effect": "Allow",
   	"Action": "cloudwatch:GetMetricStatistics",
   	"Resource": "*"
   }
   ```

   - `Buckets` only reaches buckets named `tl-…`, so don't name buckets of your own that way.
   - `KeyUsersOnlyBounded` only lets the key create users, and change their policies, when they carry `TramlineBucketKeyBoundary`. A leaked adapter key can therefore make users, but never one that reaches more than `tl-…` buckets: never an admin. It can't change the boundary policy itself, since nothing grants `iam:CreatePolicyVersion`.
   - `KeyUsers` is limited to the `/tramline/` path; keep your own users out of it.
   - `BucketSizes` is optional: without it, a bucket of more than 10,000 objects shows at least what Tramline listed.

### What Tramline makes for buckets

- **The bucket:** in the region you chose, with Block Public Access on (all four settings), object ownership enforced (ACLs off), default encryption with S3-managed keys (SSE-S3), and the tag `tramline=bucket`. Its endpoint is `https://s3.<region>.amazonaws.com`.
- **A key per service:** an IAM user `tl-…-<service>` under `/tramline/`, with `TramlineBucketKeyBoundary` as its boundary, an inline policy reaching only its bucket, and one access key. Tramline waits until AWS accepts the new key (IAM takes a few seconds) before the service starts. When the service stops referencing the bucket, the user and its key are deleted.
- **Its size:** Tramline lists the bucket every 10 minutes while it has up to 10,000 objects. Past that it reads CloudWatch's daily `BucketSizeBytes` and `NumberOfObjects` instead, which lag by up to a day, so a big bucket costs two requests a count rather than many LISTs.
- **Its cost:** S3 Standard's price in the region (e.g. $0.023 per GB-month in us-east-1), from AWS's price list and kept in the adapter's table, times what the bucket holds; a region not in the table is priced as us-east-1 and shown as an estimate. Traffic out is priced at $0.09/GB but not counted.
- **Deleting it:** Tramline deletes every object and version, then the bucket.

## Reaching Tramline

Instances enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a [Cloudflare tunnel](../public-access.md) when Tramline runs at home.

## What Tramline creates

- **Instances** from Canonical's latest Ubuntu 24.04 AMI, tagged `tramline=node` with the node's name as `Name`. Their volumes are tagged the same way.
  - A public address, and an encrypted gp3 root disk that's deleted with the instance.
  - **No IAM role and no key pair:** a compromised node has no AWS access, and nobody can SSH in. Tramline never needs SSH.
  - **IMDSv2 only, one hop:** the metadata service answers the host but not containers on Docker's bridge network, so a workload can't read the instance's user data (which holds the join token) or anything else about the machine.
- **Prices:** each size shows AWS's on-demand hourly price for Linux in the region, in US dollars, from the Price List API (fetched at most once a day per region), and $0.09/GB for traffic out to the internet, AWS's first-tier rate in the US and Europe (some regions charge more, and the first 100 GB a month are free). Its spot price is the lowest current Linux spot price across the region's availability zones, from `DescribeSpotPriceHistory` (fetched at most once an hour per region; a failure is retried after 10 minutes).
- **Spot instances:** a spot node is a one-time spot request with no maximum price, so it pays the current spot price, never more than on-demand. Tramline tries the zone with the lowest spot price first. When AWS needs the capacity back it gives two minutes' notice and terminates the instance (it isn't stopped), deleting its disk; the node then counts as gone and Tramline replaces it.
- **Placement:** you choose a region, and Tramline uses its first availability zone with room, trying the next when one is out of capacity.
- **Security group:** `tramline-mesh` in each region's default VPC, allowing UDP 51820 from anywhere and nothing else inbound. Nodes offer their public address as their mesh endpoint, so nodes elsewhere reach them directly.
- **Edge nodes:** turning on a node's Edge switch adds its instance to the security group `tramline-edge` (created in the default VPC the first time), which allows TCP 80 and 443 from anywhere (IPv4 and IPv6) and nothing else. Turning it off removes the instance from the group again; the instance's other groups, `tramline-mesh` included, stay. Caddy on the node only answers for hostnames with a public domain, and services only open ports on the node when you give them [public ports](../public-ports.md), so the rest of it stays private. SSH stays closed.
- **Public ports:** when a service on a node has [public ports](../public-ports.md), its instance gets a security group of its own, `tramline-ports-<instance ID>`, tagged `tramline=ports`.
  - It allows each port over TCP from the addresses you chose, and nothing else. Rules you add to it yourself are removed; use a group of your own for those.
  - When ports change, new rules are added before old ones are removed, so a port that stays keeps working. After a port closes, connections already open from addresses you listed [may last until they end](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/security-group-connection-tracking.html); new ones are refused.
  - When the last port closes, the instance leaves the group and the group is deleted. Removing the node does the same. If AWS won't delete the group as the node is removed, Tramline tries again the next time it changes ports or removes a node in that region; until then the group belongs to no instance, so it opens nothing.
  - AWS allows [60 rules a group and 5 groups an instance](https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html) unless you ask for more. Each address on each port is one rule. Tramline uses at most three of the groups.
- **Sending mail:** AWS [blocks outgoing connections to port 25](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-resource-limits.html#port-25-throttle) on the internet by default. A mail server can receive mail, but not deliver it to other servers, until AWS lifts this for your account: [ask for it](https://repost.aws/knowledge-center/ec2-port-25-throttle), or send through a relay on port 587 or 465.
- **Safety:** Tramline only lists, terminates and changes the security groups of instances with its tag.

## Conformance against a real account

```sh
TRAMLINE_AWS_KEY_ID=AKIA… TRAMLINE_AWS_SECRET=… TRAMLINE_AWS_REGION=us-east-1 \
  pnpm --filter @tramline/adapter-aws test
```

It starts a `t3.micro`, checks that it's listed, opens and closes its edge ports and public ports, terminates it, and checks nothing is left behind. The shared security groups stay, for the next run.

With the [bucket statements and boundary](#buckets-optional) in place, the same command also makes a `tl-conformance-…` bucket, issues and revokes two keys, and deletes the bucket again.
