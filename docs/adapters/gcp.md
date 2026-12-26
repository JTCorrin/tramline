# Google Cloud

Tramline creates nodes as Compute Engine VMs. Each VM boots Ubuntu, installs Docker, and enrolls itself through cloud-init. Removing the node deletes the VM and its disk.

You need three things: a project with the Compute Engine API on (and the Cloud Billing API, for prices), a service account key, and a Tramline URL the VMs can reach.

## Quick start

**You need:** a Google Cloud project with billing turned on. One `e2-micro` in `us-central1`, `us-east1` or `us-west1` is free.

**1. Turn on Compute Engine.** In the console, go to **APIs & Services → Library**, search for _Compute Engine API_, and click **Enable**. Then do the same for the _Cloud Billing API_, which Tramline reads sizes' prices from. Without it everything else works, but prices show as unknown.

**2. Create a service account key.**

1. Go to **IAM & Admin → Service Accounts → Create service account** and name it `tramline`.
2. Give it two roles: **Compute Instance Admin (v1)** and **Compute Security Admin**.
3. Open the account, then **Keys → Add key → Create new key → JSON**. A file downloads.

**3. Let the VMs reach Tramline.** VMs in a cloud join over the internet, so they need a public address for Tramline. [Give Tramline a public address](../public-access.md) covers both ways: a Cloudflare tunnel, or an address you already have.

**4. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Google Cloud**. Load the JSON file into **Service account key (JSON)**. That's the only field you need:

- **Project ID**, **Network**, **Image** and **Disk size** can stay empty or as they are. Tramline takes the project from the key, and uses the `default` network, Ubuntu 24.04 and a 20 GB disk.
- Leave **Open the mesh port** on. It lets your nodes reach each other over Tramline's encrypted WireGuard network (UDP 51820), and opens nothing else.

Click **Connect**, then **Test connection**. Then delete the downloaded file.

**5. Add a node.** Click **+** (or **Add machine**) inside your Google Cloud provider group on the canvas, name it, pick **us-central1** and **e2-micro**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes up to a minute while the cloud creates it. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the console it appears under **Compute Engine → VM instances** with the label `tramline=node`.

**6. Clean up.** Click **Remove** on the node. Tramline deletes the VM and its disk. The firewall rules `tramline-mesh-default` and `tramline-edge-default` stay; they cost nothing.

**If it goes wrong**

- _"Compute Engine API has not been used":_ do step 1, then wait a minute.
- _Key creation is blocked:_ your organization enforces `iam.disableServiceAccountKeyCreation`. An organization admin can lift it for the project.
- _A zone is out of capacity:_ Tramline tries the region's other zones. If they're all full, pick another region.

## The project

- **Billing:** the project needs a billing account, even for the free tier. An `e2-micro` in `us-central1`, `us-east1` or `us-west1` is free for one VM a month.
- **The APIs:** turn on the Compute Engine API (`compute.googleapis.com`) under APIs & Services → Library. A project that has never used it says so when you test the account.
- **Prices:** also turn on the Cloud Billing API (`cloudbilling.googleapis.com`). Tramline reads each size's hourly price from Google's public price catalog through it, which needs no extra role. Without it, sizes still list and machines still work, but their prices show as unknown. Tramline checks again every 10 minutes, so turning it on later is enough.

## A service account key

1. Under IAM & Admin → Service Accounts, create an account, e.g. `tramline`.
2. Give it these roles on the project:
   - **Compute Instance Admin (v1)** to create, read and delete VMs, and to tag edge nodes and nodes with public ports (`compute.instances.setTags`).
   - **Compute Security Admin** to add the firewall rules for the mesh, for edge nodes and for services' public ports, and to change and delete the last (`compute.firewalls.list`, `create`, `update` and `delete`). Without it, Tramline can't open public ports; turn off "Open the mesh port" and allow UDP 51820 to VMs tagged `tramline` yourself, and allow TCP 80 and 443 to VMs tagged `tramline-edge` if you'll have edge nodes.
3. Open the account → Keys → Add key → Create new key → JSON. The file downloads once.

Paste the file's contents into Nodes → Compute accounts → Google Cloud, or load the file there. Tramline stores it encrypted and never shows it again, so delete the download afterwards.

If key creation is blocked, your organization enforces `iam.disableServiceAccountKeyCreation`. An organization admin can lift it for this project.

## Buckets (optional)

A Google Cloud account can also hold buckets: pick it under **Where it lives** when adding a Bucket to a project. Each bucket is a Cloud Storage bucket named `tl-…`, and each service that references it gets a key of its own. Skip this section if you don't want buckets on Google Cloud.

1. **Use a project for Tramline alone.** Making buckets and their keys needs Storage Admin, which reaches every bucket in the project and can make S3 keys (HMAC keys) for any of its service accounts. In a project that holds nothing else, that's only Tramline's. The project Tramline's VMs live in is fine: they have no service account.
2. **Turn on the IAM API** (`iam.googleapis.com`) under APIs & Services → Library. The Cloud Storage JSON API is on in new projects; the Cloud Monitoring API is optional (see below).
3. **Give Tramline's service account these roles on the project:**
   - **Storage Admin** (`roles/storage.admin`) to make, configure and delete buckets, set who can use each one, and make and delete HMAC keys.
   - **A custom role for key accounts:** under IAM & Admin → Roles → Create role, add `iam.serviceAccounts.create`, `iam.serviceAccounts.delete` and `iam.serviceAccounts.get`, and nothing else. Don't use Service Account Admin instead: it can also change who may act as any service account, which a leaked key could use to take over a stronger one.
   - **Monitoring Viewer** (`roles/monitoring.viewer`), optional: without it, a bucket of more than 10,000 objects shows at least what Tramline listed.

### What Tramline makes for buckets

- **The bucket:** in the region you chose, with uniform bucket-level access (no object ACLs), public access prevention enforced, and the label `tramline=bucket`. Google encrypts everything it stores. Its S3 endpoint is `https://storage.googleapis.com`.
- **A key per service:** a service account `tl-<hash>` with no role in the project, given **Storage Object Admin** on its one bucket only, and an HMAC key for it: Cloud Storage's S3-compatible access key. A new service account takes a few seconds to be usable; Tramline waits for it. When the service stops referencing the bucket, the HMAC key is deactivated and deleted, the account's role on the bucket removed, and the account deleted.
- **Its size:** Tramline lists the bucket every 10 minutes while it has up to 10,000 objects. Past that it reads Cloud Monitoring's daily `storage/object_count` and `storage/total_bytes` instead, which lag by up to a day.
- **Its cost:** Standard storage's price in the region ($0.02 per GiB-month in us-central1, us-east1, us-west1 and europe-west1; other regions are shown as an estimate at $0.023), times what the bucket holds. Traffic out is priced at $0.12/GB but not counted.
- **Deleting it:** Tramline deletes every object and noncurrent version, then the bucket.

## Reaching Tramline

VMs enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a [Cloudflare tunnel](../public-access.md) when Tramline runs at home.

## What Tramline creates

- **VMs** named after the node, with the label `tramline=node` and the network tag `tramline`. They have a public address and **no service account**, so a compromised node has no Google Cloud access.
- **Placement:** you choose a region, and Tramline uses its first zone that has the size and room for it, trying the next one when a zone is out of capacity.
- **Firewall:** one rule per network, `tramline-mesh-<network>`, allowing UDP 51820 to the `tramline` tag. Nodes offer their public address as their mesh endpoint, so nodes elsewhere reach them directly.
- **Edge nodes:** turning on a node's Edge switch adds the network tag `tramline-edge` to its VM, and creates one rule per network the first time, `tramline-edge-<network>`, allowing TCP 80 and 443 from anywhere to that tag and nothing else. Turning it off removes the tag; the rule stays and matches nothing. Caddy on the node only answers for hostnames with a public domain, and services only open ports on the node when you give them [public ports](../public-ports.md), so the rest of it stays private. SSH stays closed.
- **Public ports:** when a service on a node has [public ports](../public-ports.md), its VM gets a network tag of its own, `tramline-ports-<hash>`, and firewall rules `tramline-ports-<hash>-<hash>` that open those ports to that tag only.
  - There is one rule for each different list of addresses: ports open to anyone share one. Each rule's description names the VM.
  - When ports change, new rules are made before old ones are deleted, so a port that stays keeps working. After a port closes, connections already open [may last until they end](https://docs.cloud.google.com/firewall/docs/firewalls); new ones are refused.
  - When the last port closes, the tag comes off the VM and the rules are deleted. Removing the node deletes them too.
  - Rules count towards the project's quota of VPC firewall rules, and a rule can list [up to 5,000 address ranges](https://docs.cloud.google.com/firewall/docs/quotas).
- **Sending mail:** Google Cloud [blocks outgoing connections to port 25](https://docs.cloud.google.com/compute/docs/tutorials/sending-mail) on the internet in most projects. A mail server can receive mail, but has to send through a relay on port 587 or 465, which aren't blocked.
- **Prices:** list prices in USD, from the Compute Engine part of the Cloud Billing catalog, read once a day for every region: each size's vCPUs at its family's core rate plus its memory at the family's RAM rate (a shared-core `e2-micro`, `e2-small` or `e2-medium` counts as 0.25, 0.5 or 1 vCPU). Committed-use, custom and sole-tenant rates aren't used, and a size whose rates aren't in the catalog shows no price rather than a guess. Spot prices come the same way from the "Spot Preemptible" rates, and a size without them shows no spot price. Egress is Premium Tier's first internet tier, $0.12 per GB.
- **Spot nodes:** a spot node is a [Spot VM](https://cloud.google.com/compute/docs/instances/spot) (provisioning model `SPOT`), with the extra label `tramline-spot=true`. Google can take it back at any time, with up to 30 seconds to shut down. Tramline sets its termination action to `DELETE`, so a reclaimed VM is deleted with its disk rather than left stopped, and Tramline replaces the node. Spot VMs don't restart on their own or live-migrate during host maintenance. They need no extra role; they use the project's preemptible quota in a region that has one, and its standard quota otherwise.
- **Safety:** Tramline only lists, deletes and tags VMs with its label, so a key with wider permissions still can't touch your other VMs.

## Conformance against a real project

```sh
TRAMLINE_GCP_KEY_FILE=key.json TRAMLINE_GCP_REGION=us-central1 \
  pnpm --filter @tramline/adapter-gcp test
```

It creates an `e2-micro`, checks that it's listed, opens and closes its edge ports and public ports, deletes it, and checks nothing is left behind. The shared firewall rules stay, for the next run.

With the [bucket roles](#buckets-optional) in place, the same command also makes a `tl-conformance-…` bucket, issues and revokes two keys, and deletes the bucket again.
