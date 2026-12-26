# Hetzner Cloud

Tramline creates nodes as Hetzner Cloud servers. Each server boots Ubuntu, installs Docker, and enrolls itself through cloud-init. Removing the node deletes the server and its public address.

You need two things: a project API token with Read & Write, and a Tramline URL the servers can reach.

## Quick start

**You need:** a Hetzner Cloud account. There's no free tier, but a `cx23` costs a few euros a month, billed by the hour.

**1. Create a token.** In the [Hetzner Console](https://console.hetzner.com/), create a project named `tramline` (or open one you have). Go to **Security → API tokens → Generate API token**, choose **Read & Write**, and copy the token. It's shown once.

**2. Let the servers reach Tramline.** Servers in a cloud join over the internet, so they need a public address for Tramline. [Give Tramline a public address](../public-access.md) covers both ways: a Cloudflare tunnel, or an address you already have.

**3. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Hetzner Cloud**, and paste the token. That's all you need: **Image** can stay as Ubuntu 24.04.

Click **Connect**, then **Test connection**.

**4. Add a node.** Click **+** (or **Add machine**) inside your Hetzner provider group on the canvas, name it, pick a location such as **fsn1 (Falkenstein)** and **cx23**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes up to a minute while Hetzner creates it. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the console it appears under **Servers** with the label `tramline=node`, behind the firewall `tramline-mesh`, which lets in only UDP 51820 for Tramline's encrypted WireGuard network.

**5. Clean up.** Click **Remove** on the node. Tramline deletes the server and its IPv4 address. The firewall `tramline-mesh` and the SSH key `tramline-no-login` stay; they cost nothing.

**If it goes wrong**

- _"rejected the API token":_ copy the whole token again, or generate a new one in the same project.
- _"The token may be read-only":_ generate a new token with **Read & Write**, and edit the account.
- _"reached a Hetzner Cloud limit":_ new accounts can run only a few servers. Pick a smaller size, or ask Hetzner to raise the limit.
- _"isn't available in this location right now":_ that size is sold out there. Pick another size or location.

## A project and a token

1. In the [Hetzner Console](https://console.hetzner.com/), create a project, e.g. `tramline`, or use one you have. Tramline only touches servers it labelled, but a project of its own keeps things tidy.
2. In the project, go to Security → API tokens → Generate API token. Choose **Read & Write**; a read-only token can't create servers. Copy the token: it is shown once.

Enter it under Nodes → Compute accounts → Hetzner Cloud. Tramline stores it encrypted and never shows it again. Testing the account checks the token with a read; whether it can write only shows when the first server is created, so pick Read & Write.

- **Limits:** new accounts can only run a few servers at once. Hetzner raises the limit on request.
- **Prices:** offers show Hetzner's hourly price without VAT, converted from your account's currency (usually euros) to US dollars at the European Central Bank's daily reference rate, so they compare with other providers'. Hetzner bills you in your own currency, so what you pay moves with the rate. The rates are kept for a day; if they can't be fetched (`www.ecb.europa.eu`), sizes are still offered, without prices.

## Reaching Tramline

Servers enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a [Cloudflare tunnel](../public-access.md) when Tramline runs at home.

## What Tramline creates

- **Per node:** a server named after the node, and a Primary IPv4 `<name>-ipv4` that is made first. Both carry the label `tramline=node`.
  - The server runs Ubuntu 24.04, the x86 or Arm build to match the size. Sizes are the location's current types up to 16 vCPUs, shared and dedicated, x86 and Arm (`cax`). The disk is the size's own.
  - It has no root password. Its SSH key, `tramline-no-login`, is generated once per project and its private half thrown away, so nobody can sign in; Tramline never needs SSH.
  - It gets no IPv6 address; the mesh and public domains use IPv4.
  - The address is set to be deleted with the server, so removing the node leaves nothing billed.
- **Mesh:** the firewall `tramline-mesh` (made once per project) is applied to every node. It lets in UDP 51820 from anywhere and nothing else, so SSH is closed too. A node's address is known before it boots, and it offers that as its mesh endpoint, so nodes elsewhere reach it directly. Rules you add to the firewall stay.
- **Edge nodes:** turning on a node's Edge switch applies a second firewall, `tramline-edge` (made the first time), to that server only. It lets in TCP 80 and 443 from anywhere; Hetzner combines the rules of every firewall on a server. Turning it off removes the firewall from the server; the firewall stays. Caddy on the node only answers for hostnames with a public domain, and services only open ports on the node when you give them [public ports](../public-ports.md), so the rest of it stays private.
- **Public ports:** when a service on the node opens public TCP ports (a mail server's, say), Tramline makes a firewall for that server alone, `tramline-ports-<server ID>`, with the label `tramline=ports`. It lets in those ports, each from the addresses the service allows. Tramline changes it when the ports change, and deletes it when the last one closes or the node is removed.
  - Don't edit this firewall: Tramline replaces its rules. If you apply it to other servers, Tramline stops changing it and says so. To open more ports, add a firewall of your own.
  - Hetzner allows 5 firewalls on a server and 50 across all your projects. A firewall holds 50 rules and 500 different addresses. Tramline says so when a limit is reached.
- **Safety:** Tramline only lists, deletes and changes servers with its label, so a token for a shared project still can't delete your other servers. It won't use a firewall or SSH key with its names unless it made them. A create that fails removes what it made.

## Buckets (optional)

Install admins can put a canvas **Bucket** on this account's Hetzner Object Storage, in Falkenstein (`fsn1`), Nuremberg (`nbg1`) or Helsinki (`hel1`). Hetzner only makes S3 keys in its console, and **a key reaches every bucket in its project**. So Tramline can't give each service a key of its own: it uses one key you paste in.

> **Every service using any bucket on this account shares that one key, and it reaches all of the project's buckets.** A service can read and write the other services' buckets, and a leaked key exposes them all. Use a Hetzner project that only Tramline uses, so the key reaches nothing else. The dialog where a bucket is placed and its **Bucket** tab say the key is shared.

1. In the project Tramline uses, go to Security → S3 credentials → Generate credentials. Copy the access key and the secret key; the secret is shown once.
2. Edit the account under Nodes → Compute accounts, and fill in **S3 access key** and **S3 secret key**. Tramline stores the secret encrypted and never shows it again. Without them, the account can't be chosen for buckets.

- **Price:** Hetzner bills Object Storage from the first bucket: a base price of €6.49 a month (excl. VAT, billed hourly up to that cap) at the time of writing, which includes 1 TB stored and 1 TB out; more is billed by use.
- **Its cost:** the €6.49 base price, in US dollars at the ECB's daily rate and split between the buckets Tramline has in the project, plus €0.0087 per TB-hour stored past 1 TB across them (about €6.35 a TB a month), split by what each holds. Traffic out past 1 TB is €1.00 a TB, priced but not counted.
- **Endpoint:** `https://<location>.your-objectstorage.com`, with the bucket addressed by name (`<bucket>.<location>.your-objectstorage.com`). The region is the location.
- **Private:** buckets are made with the `private` ACL. Hetzner doesn't encrypt what it stores by default, so Tramline shows its buckets as unencrypted; encrypt in your app for anything sensitive.
- **Keys:** a service is given the account's key when it deploys. When no service uses a bucket, there's nothing to revoke: the key belongs to the account. To replace the key, generate a new one in Hetzner, paste it into the account, and then delete the old one. Tramline gives services the new key within a minute and restarts them with it.
- **Usage:** Hetzner has no metrics API, so Tramline lists the bucket, up to 50,000 objects.
- **Deleting:** Tramline empties the bucket over S3, then deletes it.

## Conformance against a real project

```sh
TRAMLINE_HETZNER_TOKEN=… TRAMLINE_HETZNER_REGION=fsn1 TRAMLINE_HETZNER_OFFER=cx23 \
  pnpm --filter @tramline/adapter-hetzner test
```

It creates a server of that size, checks that it's listed, opens and closes its edge ports and public ports, deletes it, and checks nothing is left behind. The firewalls `tramline-mesh` and `tramline-edge` and the SSH key stay, for the next run.

With `TRAMLINE_HETZNER_S3_KEY` and `TRAMLINE_HETZNER_S3_SECRET` (and `TRAMLINE_HETZNER_S3_LOCATION`, default `fsn1`) set, it also runs the storage suite: it makes a `tl-conformance-…` bucket, issues the account's key twice, and deletes the bucket again.
