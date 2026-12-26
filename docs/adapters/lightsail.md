# AWS Lightsail

Tramline creates nodes as Lightsail instances: small machines at a fixed monthly price, with traffic included. Each instance boots Ubuntu, installs Docker, and enrolls itself through its launch script. Removing the node deletes the instance and its disk.

You need three things: an AWS account, an IAM user's access key with the policy below, and a Tramline URL the instances can reach. It's the same kind of key as for EC2 ([aws.md](aws.md)), with a Lightsail policy instead; a key can have both.

## Quick start

**You need:** an AWS account. The smallest size with an IPv4 address, `nano_3_0`, is $5 a month (512 MB, 2 vCPUs, 1 TB of traffic), billed by the hour.

**1. Create a policy.** Go to **IAM → Policies → Create policy → JSON**. Paste [this policy](#an-access-key) and name it `tramline-lightsail`. It lets the key create instances only with the tag `tramline=node`, and delete or open ports only on instances with that tag.

**2. Create a user and key.**

1. Go to **IAM → Users → Create user**, name it `tramline-lightsail`, give it no console access, and attach `tramline-lightsail`.
2. Open the user, then **Security credentials → Create access key → Application running outside AWS**.
3. Copy the **access key ID** and the **secret access key**. The secret is shown once.

**3. Let the instances reach Tramline.** Instances in a cloud join over the internet, so they need a public address for Tramline. [Give Tramline a public address](../public-access.md) covers both ways: a Cloudflare tunnel, or an address you already have.

**4. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **AWS Lightsail**, and enter the key ID and secret. Click **Connect**, then **Test connection**.

**5. Add a node.** Click **+** (or **Add machine**) inside your Lightsail provider group on the canvas, name it, pick a region such as **us-east-1 (Virginia)** and **Nano (nano_3_0)**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes a minute or two: Tramline waits for the instance to run, then closes every port but UDP 51820 (Tramline's encrypted WireGuard network). The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the Lightsail console it appears under **Instances** with the tag `tramline=node`.

**6. Clean up.** Click **Remove** on the node. Tramline deletes the instance and its disk. The key pair `tramline-no-login` stays; it holds only a public key, and costs nothing.

**If it goes wrong**

- _"not authorized to perform: lightsail:…":_ the policy isn't attached to the user, or was changed.
- _"can't use Lightsail in … yet":_ enable the region under **Account → AWS Regions**, or pick another.
- _"No availability zone … can run":_ that size is out of capacity in the region. Pick another size or region.
- _"The key pair tramline-no-login … wasn't created by Tramline":_ delete or rename that key pair under **Lightsail → Account → SSH keys**, then try again.

## The account

- **Regions:** Lightsail runs in fewer regions than EC2. Opt-in regions (Jakarta, say) only work once they're enabled under Account → AWS Regions; Tramline skips the ones the account can't use when it looks for its instances.
- **Limits:** new accounts can only run a few Lightsail instances. AWS raises the limit on request.

## An access key

1. Under IAM → Policies, create a policy from this JSON, e.g. `tramline-lightsail`:

   ```json
   {
   	"Version": "2012-10-17",
   	"Statement": [
   		{
   			"Sid": "Read",
   			"Effect": "Allow",
   			"Action": [
   				"lightsail:GetRegions",
   				"lightsail:GetBundles",
   				"lightsail:GetBlueprints",
   				"lightsail:GetInstance",
   				"lightsail:GetInstances",
   				"lightsail:GetKeyPair",
   				"lightsail:GetBuckets",
   				"lightsail:GetBucketBundles",
   				"lightsail:GetBucketAccessKeys",
   				"lightsail:GetBucketMetricData"
   			],
   			"Resource": "*"
   		},
   		{
   			"Sid": "CreateOnlyTagged",
   			"Effect": "Allow",
   			"Action": "lightsail:CreateInstances",
   			"Resource": "*",
   			"Condition": {
   				"StringEquals": { "aws:RequestTag/tramline": "node" },
   				"ForAllValues:StringEquals": { "aws:TagKeys": ["tramline"] }
   			}
   		},
   		{
   			"Sid": "CreateBucketsOnlyTagged",
   			"Effect": "Allow",
   			"Action": "lightsail:CreateBucket",
   			"Resource": "*",
   			"Condition": {
   				"StringEquals": { "aws:RequestTag/tramline": "bucket" },
   				"ForAllValues:StringEquals": { "aws:TagKeys": ["tramline"] }
   			}
   		},
   		{
   			"Sid": "TagOnlyAsTramline",
   			"Effect": "Allow",
   			"Action": "lightsail:TagResource",
   			"Resource": "*",
   			"Condition": {
   				"StringEquals": { "aws:RequestTag/tramline": ["node", "key", "bucket"] },
   				"ForAllValues:StringEquals": { "aws:TagKeys": ["tramline"] }
   			}
   		},
   		{
   			"Sid": "ChangeOnlyTagged",
   			"Effect": "Allow",
   			"Action": [
   				"lightsail:DeleteInstance",
   				"lightsail:RebootInstance",
   				"lightsail:StartInstance",
   				"lightsail:PutInstancePublicPorts",
   				"lightsail:OpenInstancePublicPorts",
   				"lightsail:CloseInstancePublicPorts",
   				"lightsail:UpdateInstanceMetadataOptions"
   			],
   			"Resource": "arn:aws:lightsail:*:*:Instance/*",
   			"Condition": { "StringEquals": { "aws:ResourceTag/tramline": "node" } }
   		},
   		{
   			"Sid": "ChangeOnlyTaggedBuckets",
   			"Effect": "Allow",
   			"Action": [
   				"lightsail:UpdateBucket",
   				"lightsail:DeleteBucket",
   				"lightsail:CreateBucketAccessKey",
   				"lightsail:DeleteBucketAccessKey"
   			],
   			"Resource": "arn:aws:lightsail:*:*:Bucket/*",
   			"Condition": { "StringEquals": { "aws:ResourceTag/tramline": "bucket" } }
   		},
   		{
   			"Sid": "NoLoginKey",
   			"Effect": "Allow",
   			"Action": "lightsail:ImportKeyPair",
   			"Resource": "*"
   		}
   	]
   }
   ```

   - `CreateOnlyTagged` means the key can only create instances tagged `tramline=node`, and `ChangeOnlyTagged` that it can only delete, restart, open ports on, or change the metadata settings of instances with that tag. These are exactly the actions Tramline calls; there is no `lightsail:*`.
   - `TagOnlyAsTramline`: Lightsail needs `lightsail:TagResource` to tag an instance as it's created, and to tag the `tramline-no-login` key pair. IAM can't tell tagging a new instance from tagging an existing one, so a leaked key could tag one of your other Lightsail instances `tramline=node` and then delete it. If the account runs Lightsail instances you care about, give Tramline an AWS account of its own (AWS Organizations makes that free and quick).
   - `CreateBucketsOnlyTagged` and `ChangeOnlyTaggedBuckets` are for buckets (below): Tramline can only make buckets tagged `tramline=bucket`, and only change, delete or make keys for buckets with that tag. Leave them out if you won't put buckets on this account.
   - `NoLoginKey` imports the public half of a key pair once per region (below). Lightsail doesn't support tag conditions on importing keys.

2. Under IAM → Users, create a user, e.g. `tramline-lightsail`, with no console access, and attach the policy.
3. Open the user → Security credentials → Create access key → "Application running outside AWS". Copy both the access key ID and the secret; the secret is shown once.

Enter them under Nodes → Compute accounts → AWS Lightsail. Tramline stores the secret encrypted and never shows it again. Testing the account lists regions and instances, which shows the key works and the policy is attached.

## Reaching Tramline

Instances enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a [Cloudflare tunnel](../public-access.md) when Tramline runs at home.

## What Tramline creates

- **Instances** named after the node, from the region's current Ubuntu 24.04 blueprint (looked up with `GetBlueprints`), tagged `tramline=node`, IPv4 only, in the region's first availability zone (by name) that has room; it tries the next when one is out of capacity.
- **Sizes:** the region's active Linux bundles (Lightsail's "instance plans") with a public IPv4 address, up to 16 vCPUs. The disk is the bundle's own. The cheaper IPv6-only bundles (`*_ipv6_*`, from $3.50 a month) are left out: the mesh and edge nodes need IPv4. So the cheapest size is `nano_3_0`, $5 a month for 512 MB, 2 vCPUs, 20 GB and 1 TB of traffic.
- **Prices:** Lightsail charges a fixed hourly price up to the bundle's monthly price; it publishes $0.0067 an hour for the $5 plan, which is the monthly price over 744 hours (31 days). Offers show that hourly price, and never more than the monthly price over 730 hours. Each size shows the traffic its plan includes a month (from `GetBundles`: half as much in Mumbai, Sydney, Jakarta, Malaysia, Hong Kong and São Paulo), and Lightsail's overage rate for traffic out past it in that region, from $0.09/GB in the US and Europe to $0.17/GB in Sydney ([source](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-faq-data-transfer-allowance.html)). Lightsail counts traffic in and out against the allowance, and pools it across instances of the same bundle in a region.
- **No login:** Lightsail puts an SSH key on every instance, and its default one is a key pair whose private half anyone with console access can download. Tramline instead gives instances `tramline-no-login`: an RSA public key it generates and imports once per region, tagged `tramline=key`, whose private half is thrown away at once, so nobody holds a key that opens these instances. Tramline never needs SSH, and port 22 is closed anyway (below). It won't use a key pair with that name that it didn't tag.
- **Ports:** Lightsail opens TCP 22 (and sometimes 80) on a new instance. Once the instance runs, Tramline replaces its firewall rules with one: UDP 51820 from anywhere, the WireGuard mesh. That also closes Lightsail's browser-based SSH.
- **Edge nodes:** turning on a node's Edge switch opens TCP 80 and 443 from anywhere on that instance only (one rule each, so this leaves rules you add yourself); turning it off closes them. Caddy on the node only answers for hostnames with a public domain, and services only open ports on the node when you give them [public ports](../public-ports.md), so the rest of it stays private.
- **Public ports:** when a service on the node opens public TCP ports (a mail server's, say), Tramline opens them in the same instance's firewall, each from the addresses the service allows. It closes them when the service no longer needs them. This needs nothing new in the policy.
  - An instance has one firewall, and its rules don't say who made them. So when public ports change, Tramline closes every TCP port but its own, 80 and 443, and any "All protocols" rule. That includes a TCP rule you added, such as SSH. UDP and ICMP rules you added stay.
  - Lightsail allows 60 addresses in an instance's firewall, counted for each port. The mesh port takes one, and an edge node's two more. Tramline says so when there are too many; combine addresses into ranges.
- **Metadata:** the instance's metadata service is set to IMDSv2 tokens only with a hop limit of 1, so it answers the host but not containers on Docker's bridge network: a workload can't read the user data, which holds the join token. Lightsail has no instance roles, so there are no AWS credentials on the machine at all.
- **The launch script:** Lightsail runs launch scripts after a shell script of its own (which sets up its browser SSH), so Tramline's user data is a shell script rather than cloud-config. It installs Docker and enrolls the machine, retrying for most of the join token's hour, the same script the other clouds run through cloud-init.
- **The address:** the node offers the instance's public IPv4 address, read from the metadata service, as its mesh endpoint, so nodes elsewhere reach it directly. Tramline doesn't attach a static IP: the public address only changes when an instance is stopped and started, which Tramline never does, and a static IP left behind by a failed create would be billed. An instance you stop and start yourself comes back with a new address, while the node keeps offering the one it enrolled with, so replace such a node rather than restarting it from the Lightsail console.
- **Disks don't grow:** a Lightsail bundle's disk can't be resized in place; a bigger one means a snapshot and a new instance with a new name and address. So Tramline can't grow a Lightsail node's disk; add a bigger node and move services to it instead.
- **Safety:** Tramline only lists, deletes and changes instances with its tag, and refuses the rest. A create that fails part-way (a zone out of capacity, a port or metadata call refused, an instance that doesn't start within 5 minutes) deletes the instance it made. Removing a node that's already gone succeeds.

## Buckets (optional)

Install admins can put a canvas **Bucket** on this account's Lightsail object storage, in any Lightsail region. It needs the bucket statements in the policy above and nothing else: no S3 permissions, since Lightsail makes the keys itself.

- **Price:** each bucket is billed by its plan. Tramline picks the region's cheapest active one (from `GetBucketBundles`): $1 a month for 5 GB stored and 25 GB out at the time of writing. Past that, Lightsail charges overage per GB. Change a bucket's plan in the Lightsail console if it grows (once per billing cycle).
- **Its cost:** the plan ($1 a month for 5 GB stored and 25 GB out), plus the region's overage for storage past 5 GB (e.g. $0.023/GB in us-east-1), from Lightsail's price page. Traffic out past 25 GB is priced but not counted.
- **Shared key:** Lightsail allows two access keys per bucket and no more, so **every service using a bucket shares one key**. It reaches that bucket only, and is revoked when no deployment uses it any more. The bucket's panel and the dialog where it's placed say so. The other slot is used briefly to empty a bucket before it's deleted.
- **Private:** buckets are made with objects private and public overrides off (`UpdateBucket` access rules), tagged `tramline=bucket`. Tramline refuses to touch a bucket by the same name without its tag. Lightsail's buckets are S3 buckets, which encrypt what they store.
- **Endpoint:** `https://s3.<region>.amazonaws.com`; the bucket is addressed by name.
- **Usage:** from Lightsail's daily `BucketSizeBytes` and `NumberOfObjects` metrics, so it lags by up to a day.
- **Deleting:** Tramline revokes the key, empties the bucket over S3 with a key made just for that (deleted afterwards), then deletes the bucket.
- **Names:** bucket names are global across AWS; Tramline's are `tl-` and two random-looking IDs, so a clash is unlikely, and an error says so if one happens.

If a bucket ever has two keys Tramline didn't clean up (a call that failed half-way), new keys fail with a message saying so: delete the unused one under Storage → the bucket → Permissions in the Lightsail console.

## Conformance against a real account

```sh
TRAMLINE_LIGHTSAIL_KEY_ID=AKIA… TRAMLINE_LIGHTSAIL_SECRET=… TRAMLINE_LIGHTSAIL_REGION=us-east-1 \
  pnpm --filter @tramline/adapter-lightsail test
```

It creates a `nano_3_0` (or `TRAMLINE_LIGHTSAIL_OFFER`), checks that it's listed, opens and closes its edge ports and public ports, deletes it, and checks nothing is left behind. The key pair `tramline-no-login` stays, for the next run.

With the bucket statements in place, `TRAMLINE_LIGHTSAIL_BUCKETS=1` also runs the storage suite: it makes a `tl-conformance-…` bucket (billed for the hour or so it exists), issues and revokes two keys, and deletes it again.
