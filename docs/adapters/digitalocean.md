# DigitalOcean

Tramline creates nodes as DigitalOcean Droplets. Each Droplet boots Ubuntu, installs Docker, and enrolls itself through cloud-init. Removing the node deletes the Droplet.

You need two things: a personal access token that can create Droplets and firewalls, and a Tramline URL the Droplets can reach.

## Quick start

**You need:** a DigitalOcean account. There's no free tier, but the smallest Droplet costs $4 a month, billed by the second.

**1. Create a token.** In the [DigitalOcean control panel](https://cloud.digitalocean.com/), go to **API → Tokens → Generate New Token**. Name it `tramline`, and choose **Full Access** (or the custom scopes listed [below](#a-token)). Copy the token. It's shown once.

**2. Let the Droplets reach Tramline.** Droplets join over the internet, so they need a public address for Tramline. [Give Tramline a public address](../public-access.md) covers both ways: a Cloudflare tunnel, or an address you already have.

**3. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **DigitalOcean**, and paste the token. **Image** can stay as Ubuntu 24.04.

Click **Connect**, then **Test connection**.

**4. Add a node.** Click **+** (or **Add machine**) inside your DigitalOcean provider group on the canvas, name it, pick a region such as **nyc3 (New York 3)** and a size such as **s-1vcpu-1gb**, then **Create machine**.

**Create machine** takes about a minute while DigitalOcean creates the Droplet. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. In the control panel it appears under **Droplets** with the tag `tramline`, behind the cloud firewall `tramline-mesh`, which lets in only UDP 51820 for Tramline's encrypted WireGuard network.

**5. Clean up.** Click **Remove** on the node. Tramline deletes the Droplet. The firewall `tramline-mesh`, the tag and the SSH key `tramline-no-login` stay; they cost nothing.

**If it goes wrong**

- _"rejected the API token":_ copy the whole token again; it may also have expired. Generate a new one and edit the account.
- _"The token may be read-only or missing a scope":_ generate a token with **Full Access** or every scope in the guide, and edit the account.
- _"reached its DigitalOcean Droplet limit":_ new accounts can run only a few Droplets. Remove one, or ask DigitalOcean to raise the limit.
- _"isn't available in this region right now":_ pick another size or region.

## A token

In the [DigitalOcean control panel](https://cloud.digitalocean.com/), go to **API → Tokens → Generate New Token**. Give it a name, e.g. `tramline`, and pick an expiration. If it expires, Tramline stops being able to manage Droplets until you edit the account with a new token, so pick one you'll remember or **No expiry**.

For its scopes, choose **Full Access**, or **Custom Scopes** with exactly these:

| Resource   | Scopes                       | Why                                                                                                      |
| ---------- | ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| droplet    | create, read, delete         | the nodes                                                                                                |
| firewall   | create, read, update, delete | `tramline-mesh`, `tramline-edge`, and a firewall per Droplet with [public ports](#what-tramline-creates) |
| ssh_key    | create, read                 | the throwaway key, so no root password is emailed                                                        |
| tag        | create, read                 | the `tramline` tag that marks Tramline's Droplets                                                        |
| image      | read                         | the Ubuntu image                                                                                         |
| actions    | read                         | waiting for a Droplet to be created                                                                      |
| regions    | read                         | regions                                                                                                  |
| sizes      | read                         | sizes and their prices                                                                                   |
| spaces_key | create, read, delete         | only for [buckets](#buckets-optional): a key per service                                                 |

`firewall` **delete** is only used for public ports. A token made without it still closes them, but leaves an empty firewall behind, which does nothing. A token's scopes are easiest to change by making a new one and editing the account.

Copy the token (it starts with `dop_v1_`): it is shown once. Enter it under Nodes → Compute accounts → DigitalOcean. Tramline stores it encrypted and never shows it again. Testing the account checks the token with a read; whether it can write only shows when the first Droplet is created.

A token works for the team it was made in. Tramline only touches Droplets with its tag, but a team of its own keeps things tidy.

- **Limits:** new accounts can only run a few Droplets at once. DigitalOcean raises the limit on request.
- **Prices:** offers show each size's hourly price, or its monthly price spread over 730 hours when that's lower. Droplets are billed by the second up to a monthly cap, so one that runs all month costs the monthly price. Sizes without a cap (the `s5-` ones) cost their hourly price.
- **Traffic:** each size includes some transfer out a month (its `transfer`, in TB; DigitalOcean shows 1 TB as 1,000 GiB, which Tramline counts as 1,000 GB). Past that, it's $0.01 per GiB, which Tramline counts as $0.01 per GB. DigitalOcean pools transfer across all of an account's Droplets, so the per-machine allowance in price comparisons is conservative: a node that sends a lot can use what quieter Droplets don't.

## Buckets (optional)

A DigitalOcean account can also hold buckets in Spaces, DigitalOcean's S3-compatible object storage: pick it under **Where it lives** when adding a Bucket to a project. Skip this section if you don't want buckets on DigitalOcean.

**What it costs:** Spaces is a subscription that starts with the account's first bucket: at least **$5 a month**, which includes 250 GiB stored across all of the account's buckets and 1 TiB of transfer out, billed even when the buckets are empty. Tramline shows this where you pick the account. The subscription only stops when you cancel it in the control panel; deleting the last bucket doesn't.

1. **A Spaces access key for making buckets.** DigitalOcean's API has no calls for buckets themselves, so Tramline makes, empties, counts and deletes them through Spaces' S3 API. Under **Spaces Object Storage → Access Keys → Create Access Key**, choose **Full Access**, name it e.g. `tramline`, and copy both halves. Enter them as **Spaces access key** and **Spaces secret key** on the compute account. Tramline keeps the secret encrypted.
2. **The token needs `spaces_key` create, read and delete** (see the table above) to make each service's key. A Full Access token has them.

### What Tramline makes for buckets

- **The bucket:** a Space named `tl-…` in the region you chose, with a private ACL. Spaces encrypts what it stores. Its S3 endpoint is `https://<region>.digitaloceanspaces.com`.
- **A key per service:** a Spaces access key named after the bucket and the service, with one grant: **read and write on that bucket only**. When the service stops referencing the bucket, Tramline deletes the key; it only deletes a key whose single grant is on that bucket, so the account's own keys are never touched.
- **Its size:** Tramline lists the bucket every 10 minutes. Spaces has no API for a bucket's size, so past 50,000 objects the count is what it listed: a lower bound.
- **Its cost:** the $5-a-month Spaces subscription, split between the buckets Tramline has on the account, plus $0.02 per GiB stored past 250 GiB across them, split by what each holds. Traffic out past 1 TiB is $0.01/GiB, priced but not counted.
- **Deleting it:** Tramline deletes every object and version, then the bucket.

Spaces has no switch like S3's Block Public Access: a service's key can upload an object with a `public-read` ACL. The bucket is private and Tramline never makes anything public, but code with the key can.

## Reaching Tramline

Droplets enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a [Cloudflare tunnel](../public-access.md) when Tramline runs at home.

## What Tramline creates

- **Per node:** a Droplet named after the node, with the tag `tramline`.
  - It runs Ubuntu 24.04 (`ubuntu-24-04-x64`). Sizes are the region's available sizes up to 16 vCPUs; all of DigitalOcean's are x86. GPU Droplets are left out: they need their own images, and DigitalOcean lists them apart from other Droplets. The disk is the size's own.
  - It has no root password. Its SSH key, `tramline-no-login`, is generated once per account and its private half thrown away, so nobody can sign in; Tramline never needs SSH. The web console's agent, monitoring, backups and IPv6 are turned off.
- **The address:** every Droplet has a public IPv4 (Tramline asks for public networking), and keeps it until it's deleted, even while powered off. Cloud-init reads it from the Droplet's metadata service and offers it as the node's mesh endpoint, so nodes elsewhere reach it directly. Tramline doesn't use a reserved IP: one can only be assigned once the Droplet is running, traffic to it arrives on the Droplet's anchor address while replies leave from its own address (which breaks WireGuard without routing changes), and an unassigned one is billed.
- **Mesh:** the cloud firewall `tramline-mesh` (made once per account) applies to the tag `tramline`, so every node gets it as it's created. It lets in UDP 51820 from anywhere and nothing else, so SSH is closed too, and lets everything out.
- **Edge nodes:** turning on a node's Edge switch adds that Droplet, by ID, to a second firewall, `tramline-edge` (made the first time). It lets in TCP 80 and 443 from anywhere; DigitalOcean combines the rules of every firewall on a Droplet. Turning it off takes the Droplet out; the firewall stays. Caddy on the node only answers for hostnames with a public domain, and services only open ports on the node when you give them [public ports](../public-ports.md), so the rest of it stays private.
- **Public ports:** when a service on the node opens public TCP ports (a mail server's, say), Tramline makes a firewall for that Droplet alone, `tramline-ports-<Droplet ID>`. It lets in those ports, each from the addresses the service allows. Tramline changes it when the ports change, and deletes it when the last one closes or the node is removed. DigitalOcean allows 50 rules in a firewall, so 50 public ports on a Droplet.
- **Safety:** Tramline only lists, deletes and changes Droplets with its tag, so a token for a shared account still can't delete your other Droplets. Don't put the `tramline` tag on a Droplet of your own: Tramline would treat it as a node, and the mesh firewall would apply to it. A create that fails removes the Droplet.
  - DigitalOcean firewalls and SSH keys have no labels, so Tramline recognises its own by their contents: a firewall with its name and exactly the rules it gives it (and, for `tramline-edge`, applied to no tag), a firewall named after a Droplet's ID that applies to that Droplet alone, to no tag, and only lets in single TCP ports from IPv4 addresses, and an ed25519 key with its name whose comment is `tramline-no-login`. It won't use or change one with those names that doesn't match. To open more ports on nodes, add a firewall of your own rather than editing Tramline's; editing them makes Tramline refuse to use them.

## Not supported

- **Growing a disk** from Tramline: DigitalOcean only grows a Droplet's disk by moving it to a bigger size, which changes its CPU, memory and price, needs it powered off, and can't be undone. Resize it in the control panel if you need to; or attach a volume.
- **Spot machines:** DigitalOcean has none for ordinary Droplets.

## Conformance against a real account

```sh
TRAMLINE_DIGITALOCEAN_TOKEN=… TRAMLINE_DIGITALOCEAN_REGION=nyc3 TRAMLINE_DIGITALOCEAN_OFFER=s-1vcpu-512mb-10gb \
  pnpm --filter @tramline/adapter-digitalocean test
```

It creates a Droplet of that size, checks that it's listed, opens and closes its edge ports and public ports, deletes it, and checks nothing is left behind. The firewalls `tramline-mesh` and `tramline-edge`, the tag and the SSH key stay, for the next run.

Adding `TRAMLINE_DIGITALOCEAN_SPACES_KEY`, `TRAMLINE_DIGITALOCEAN_SPACES_SECRET` and optionally `TRAMLINE_DIGITALOCEAN_SPACES_REGION` (default `ams3`) also makes a `tl-conformance-…` Space, issues and revokes two keys, and deletes it again. Note that this starts the Spaces subscription if the account has none.
