# Linode (Akamai Cloud)

Tramline creates nodes as Linodes. Each Linode boots Ubuntu, installs Docker, and enrolls itself through cloud-init. Removing the node deletes the Linode.

You need two things: a personal access token with Read/Write for Linodes and Firewalls, and a Tramline URL the Linodes can reach.

## Quick start

**You need:** a Linode account with a payment method. There's no free tier, but a Nanode (1 vCPU, 1 GB) costs $5 a month, billed by the hour, with 1 TB of traffic out included.

**1. Create a token.** In [Cloud Manager](https://cloud.linode.com/), open your profile menu (top right) → **API Tokens** → **Create a Personal Access Token**. Name it `tramline`, pick an expiry, set **Linodes** and **Firewalls** to **Read/Write** and everything else to **No Access**, then **Create Token** and copy it. It's shown once.

**2. Let the Linodes reach Tramline.** Linodes join over the internet, so they need a public address for Tramline. [Give Tramline a public address](../public-access.md) covers both ways: a Cloudflare tunnel, or an address you already have.

**3. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Linode**, and paste the token.

Click **Connect**, then **Test connection**.

**4. Add a node.** Click **+** (or **Add machine**) inside your Linode provider group on the canvas, name it, pick a region such as **us-east (Newark, NJ)** and a size such as **Nanode 1GB**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

The node shows _Waiting to enroll_ for a few minutes while the Linode boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In Cloud Manager it appears under **Linodes** with the tag `tramline`, behind the Cloud Firewall `tramline-mesh`, which lets in only UDP 51820 for Tramline's encrypted WireGuard network. Its root password is random, never kept, and locked, and password sign-in over SSH is off.

**5. Clean up.** Click **Remove** on the node. Tramline deletes the Linode, and billing stops. The firewalls `tramline-mesh` and `tramline-edge` stay; they cost nothing. A firewall of the Linode's own, made for [public ports](#public-ports), is deleted with it.

**If it goes wrong**

- _"rejected the personal access token":_ copy the whole token again, or create a new one; check it hasn't expired.
- _"needs Read/Write for Linodes and Firewalls":_ create a token with both scopes, and edit the account.
- _"needs configuration-profile interfaces":_ under **Account → Settings**, let new Linodes use configuration-profile interfaces, not only Linode interfaces.
- _"reached a Linode limit" about firewalls:_ delete Cloud Firewalls you don't use, or ask Linode's support to raise the limit.
- _A region is missing:_ only regions with the Metadata service (which cloud-init needs) and Cloud Firewalls are listed.

## A personal access token

1. Sign in to [Cloud Manager](https://cloud.linode.com/), open your profile menu (top right) and choose **API Tokens** → **Create a Personal Access Token**.
2. Give it a label, e.g. `tramline`, and pick when it expires. Tramline stops being able to create or remove machines once it does, so pick **Never** or put a reminder in your calendar.
3. Set **Linodes** to **Read/Write** and **Firewalls** to **Read/Write**. Leave everything else at **No Access**: Tramline reads regions, sizes and prices from Linode's public catalogue, which needs no scope. For [buckets](#buckets-optional), also set **Object Storage** to **Read/Write**.
4. Click **Create Token** and copy it: it is shown once.

Enter it under Nodes → Compute accounts → Linode. Tramline stores it encrypted and never shows it again. Testing the account checks the token can read Linodes and Firewalls; whether it can write only shows when the first Linode is created, so pick Read/Write for both.

- **Limits:** new accounts can only run a few Linodes at once. Linode's support raises the limit on request.
- **Interfaces:** Tramline creates Linodes with configuration-profile interfaces, so the firewall covers the whole Linode. Accounts created before or after Linode Interfaces became generally available allow these by default. If your account is set to **Linode Interfaces only** (Account → Settings), creating a node fails and says so; allow configuration-profile interfaces again to use Tramline.

## Buckets (optional)

A Linode account can also hold buckets in Object Storage: pick it under **Where it lives** when adding a Bucket to a project. All it needs is **Object Storage: Read/Write** on the token. Skip this section if you don't want buckets on Linode.

**What it costs:** Object Storage is a subscription that starts with the account's first bucket: at least **$5 a month**, which includes 250 GB stored, billed even when the buckets are empty. Tramline shows this where you pick the account. It only stops when you cancel Object Storage in Cloud Manager; deleting the last bucket doesn't.

**Regions** are Object Storage's S3 endpoints, e.g. `us-east-1` or `us-iad-10`, listed with their Linode region and endpoint type (E0–E3). A region can have more than one; each has its own hostname, which is the bucket's endpoint (`https://<endpoint>.linodeobjects.com`).

### What Tramline makes for buckets

- **The bucket:** a bucket named `tl-…` at the chosen endpoint, with a private ACL and CORS off. Linode doesn't say Object Storage encrypts at rest, so Tramline shows these buckets as not encrypted: encrypt in your app for anything sensitive.
- **A key per service:** a limited access key with **read_write** on that one bucket, labelled with the bucket's name and a hash of the service. When the service stops referencing the bucket, Tramline deletes the key; it only deletes a limited key whose single grant is that bucket, so other keys are never touched.
- **Its size:** read from the bucket's own object count and size in Linode's API, one call every 10 minutes however big it is.
- **Its cost:** the $5-a-month Object Storage subscription, split between the buckets Tramline has on the account, plus $0.02 per GB stored past 250 GB across them, split by what each holds. Traffic out past the transfer pool is $0.005/GB, priced but not counted.
- **Deleting it:** Linode's API can't delete objects in bulk, so Tramline makes a short-lived limited key on the bucket, deletes every object and version through the S3 API with it, deletes that key, then deletes the bucket.

Object Storage has no switch like S3's Block Public Access: a service's key can upload an object with a `public-read` ACL. The bucket is private and Tramline never makes anything public, but code with the key can.

## Public ports

When a service on the node opens [public ports](../public-ports.md), Tramline opens them in Linode's firewall too. The token needs nothing more than Read/Write for Linodes and Firewalls.

- **Its own firewall:** a Linode can be in only one Cloud Firewall at a time, so one with public ports gets its own, `tramline-ports-<Linode ID>`, tagged `tramline`. It lets in UDP 51820, TCP 80 and 443 if it's an edge node, and each public port from the addresses you allow. Other Linodes aren't affected.
- **Changes:** Tramline finishes the firewall before it moves the Linode into it, and later changes replace its rules in one call. The Linode is never without a firewall.
- **Closing them:** when the last port closes, the Linode goes back to `tramline-mesh` or `tramline-edge`, and its own firewall is deleted. Removing the node deletes it too.
- **Your own rules:** don't add rules to `tramline-ports-…`; Tramline removes them when it next changes the public ports. Rules you added to `tramline-mesh` or `tramline-edge` don't apply to a Linode while it's in its own firewall. If you put another machine in it, Tramline leaves the firewall in place instead of deleting it.
- **Limits:** a Cloud Firewall holds 25 rules, and a rule 255 addresses. That leaves room for 23 public ports on a Linode, fewer if a port allows more than 255 addresses. Linode doesn't publish how many firewalls an account can have.
- **Sending mail:** Linode blocks outgoing connections to ports 25, 465 and 587 on some accounts created after 5 November 2019. A mail server there can receive mail but not send it. [Ask Linode's support](https://techdocs.akamai.com/cloud-computing/docs/send-email) to lift it: say what you send, and from which domains.

## Reaching Tramline

Linodes enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a [Cloudflare tunnel](../public-access.md) when Tramline runs at home.

## Regions and sizes

- **Regions:** those that are up and have Linodes, Cloud Firewalls and the **Metadata** service. Cloud-init gets its user data from the Metadata service, so a region without it couldn't enroll the machine and isn't listed. Distributed (edge) regions are left out too: they're being retired, and they don't include transfer.
- **Sizes:** the region's shared, dedicated, high-memory and premium plans up to 16 vCPUs, all x86, leaving out any Linode marks as unavailable there. Every Linode gets a public IPv4 address, which the mesh and edge nodes need. GPU and accelerated (video transcoding) plans aren't offered: they need drivers Tramline's cloud-init doesn't install and approval on the account, and Linode's API doesn't say how much memory their GPUs have.
- **Disk:** the plan's own. A Linode's disk can't grow past its plan, so Tramline can't resize it; to get a bigger disk, resize the Linode to a larger plan in Cloud Manager.

## Prices

- **Per hour, capped per month:** Linode bills by the hour up to the plan's monthly price, so offers show the lower of the hourly price and the monthly price ÷ 730. Plans without a monthly price (G8 Dedicated, for instance) show their hourly price.
- **Region prices:** some regions (such as Jakarta and São Paulo) cost more; offers use that region's price when Linode lists one.
- **Transfer:** each plan includes some traffic out a month (`includedEgressGb`), and the comparison charges only what goes past it, at Linode's overage rate for the region ($0.005/GB in most regions at the time of writing; Linode's network transfer prices are read from its API, so regional rates are used). Some plans, such as G8 Dedicated, include no transfer, so all their traffic is charged. Linode pools the transfer of every Linode on an account (per region, for the regions with their own pool), so a machine that sends more than its own share is often still covered by the rest. The figure per machine is therefore conservative.

## What Tramline creates

- **Per node:** a Linode named after the node (Linode labels are 3 to 64 letters, digits and hyphens, starting with a letter; they're unique on the account), with the tag `tramline`.
  - It runs Ubuntu 24.04 (`linode/ubuntu24.04`), booted at once, with cloud-init user data passed through the Metadata service, and no private IP.
  - **No usable password:** Linode requires a root password at create, so Tramline makes a long random one for each Linode, sends it to Linode once, and never stores or logs it. Linode also gets an SSH key whose private half is thrown away at once, so nobody can sign in with it. Cloud-init then turns off password sign-in over SSH (`ssh_pwauth: false`) and locks the root password, so it can't be used even on the Lish console. The mesh firewall keeps port 22 closed anyway. Tramline never needs SSH; if you ever need a shell, reset the root password in Cloud Manager, which works on a powered-off Linode.
  - Its mesh address is its public IPv4, which the create response already has; cloud-init reads the same address from the machine's own interface, so no metadata lookup is needed.
- **Mesh:** the Cloud Firewall `tramline-mesh` (made once per account, tagged `tramline`) is attached to every Linode at create. Its inbound policy drops everything but UDP 51820 from anywhere, so SSH is closed too; traffic out is allowed. If a Linode somehow ends up without it, or without a public IPv4, Tramline deletes it rather than leave it running. Rules you add to the firewall stay.
- **Edge nodes:** a Linode can be in only one Cloud Firewall at a time, so the edge firewall can't be added beside the mesh one. Instead, there's a second firewall, `tramline-edge` (made the first time, tagged `tramline`), which lets in UDP 51820 like the mesh one, plus TCP 80 and 443. Turning on a node's Edge switch moves that Linode from `tramline-mesh` to `tramline-edge`, and turning it off moves it back. Each move is one call that replaces the Linode's firewall, so it's never without one. Caddy on the node only answers for hostnames with a public domain, and services only open ports on the node when you give them [public ports](../public-ports.md), so the rest of it stays private.
- **Safety:** Tramline only lists, deletes and changes Linodes with its tag, so a token for a shared account still can't delete your other Linodes. It won't use or change a firewall with its names unless it made it (it carries the tag), and it won't move a Linode that someone put behind a firewall of their own. A create that fails deletes the Linode if one was made, including when Linode answers with an error after making it. The two shared firewalls stay; they cost nothing.

## Conformance against a real account

```sh
TRAMLINE_LINODE_TOKEN=… TRAMLINE_LINODE_REGION=us-east TRAMLINE_LINODE_OFFER=g6-nanode-1 \
  pnpm --filter @tramline/adapter-linode test
```

It creates a Linode of that size, checks that it's listed, opens and closes its edge ports and some public ports, deletes it, and checks nothing is left behind. The shared firewalls stay, for the next run. A Nanode costs a cent or two for the few minutes it runs.

With `TRAMLINE_LINODE_BUCKETS=1` (and optionally `TRAMLINE_LINODE_BUCKET_REGION`, default `us-east-1`), and Object Storage Read/Write on the token, it also makes a `tl-conformance-…` bucket, issues and revokes two keys, and deletes it again. This starts the Object Storage subscription if the account has none.
