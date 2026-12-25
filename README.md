<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
  <img src="docs/images/logo-light.svg" alt="Tramline logo" width="88" height="88">
</picture>

# Tramline

**The deploy experience you love, on infrastructure you own.**

An open-source, self-hosted platform inspired by [Railway](https://railway.com). Draw your stack on a canvas, push to deploy, and keep your code, secrets and data on hardware you control.

[![CI](https://github.com/JTCorrin/tramline/actions/workflows/ci.yml/badge.svg)](https://github.com/JTCorrin/tramline/actions/workflows/ci.yml)
[![Security](https://github.com/JTCorrin/tramline/actions/workflows/security.yml/badge.svg)](https://github.com/JTCorrin/tramline/actions/workflows/security.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange.svg)](docs/roadmap.md)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[Why Tramline](#why-tramline) · [Tour](#a-quick-tour) · [Get started](#get-started) · [Add machines](#add-machines) · [Roadmap](#roadmap) · [Contributing](#contributing)

<br>

<img src="docs/images/canvas.png" alt="The Tramline canvas: a Postgres database, a Docker image and a GitHub repo as connected services, with the right-click menu open to add a database" width="100%">

</div>

<br>

## Why Tramline

Platforms like Railway made deploying feel effortless: a canvas instead of YAML, a database in two clicks, a URL on every push. But your code, your customers' data and your secrets live on someone else's machines, and you pay their prices. Tramline brings that experience home.

<table>
<tr>
<td width="33%" valign="top">

### 🔒 Private

Your code, data and secrets never leave your infrastructure. Run it on a laptop, a homelab or your own servers. No telemetry, no vendor lock-in.

</td>
<td width="33%" valign="top">

### 🛡️ Secure by default

The safe choice is the default. Secrets are encrypted at rest, containers are locked down, builds are rootless, every image is scanned for vulnerabilities, and backups are encrypted before they leave the node.

</td>
<td width="33%" valign="top">

### ⚡ Actually pleasant

A real canvas, live logs, zero-downtime deploys, push-to-deploy from GitHub, one-click databases, and a data browser. All the comfort of a hosted platform.

</td>
</tr>
</table>

## A quick tour

<table>
<tr>
<td width="50%" valign="top">

**Deploy anything, watch it live**<br>
Builds from a GitHub repo (no Dockerfile needed, thanks to [Railpack](https://railpack.com)) or any Docker image. Logs stream in as it happens, and every old deployment is a one-click rollback.

<img src="docs/images/deployments.png" alt="Deployment history with live logs and rollback">

</td>
<td width="50%" valign="top">

**Look inside your database**<br>
Postgres, MySQL, Redis and MongoDB in a click, each with a volume and generated credentials. Browse your Postgres tables right in the panel, read-only by construction.

<img src="docs/images/data-browser.png" alt="Read-only Postgres data browser showing a customers table">

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Variables that connect your stack**<br>
Reference one service from another with `${{Postgres.DATABASE_URL}}` and the canvas draws the connection for you. Values are encrypted, and sealed variables can be written but never read back.

<img src="docs/images/variables.png" alt="Service variables with an encrypted value">

</td>
<td width="50%" valign="top">

**Push to deploy**<br>
Connect GitHub once, then every push to your branch ships. Watch paths skip rebuilds that don't matter, and changes are staged so you review them before they go out. A change to variables alone runs the image already built, in seconds, unless it's a variable frameworks bake into a build (`NEXT_PUBLIC_…`, `VITE_…`) or the service is set to **Rebuild when variables change**; **Rebuild** on a deployment builds its commit again. With **Pull request previews** on (the environment menu), every pull request gets its own copy of an environment, building its branch at its own URL, until it closes.

<img src="docs/images/source.png" alt="Service settings: GitHub source, deploy on push, builder and watch paths">

</td>
</tr>
</table>

### Built for AI agents too

Tramline ships an [MCP](https://modelcontextprotocol.io) server, so Claude, Cursor and other agents can inspect your projects, read logs and deploy. Each agent's access is limited to the scopes of its token, and everything it does is recorded in the audit log.

```bash
claude mcp add tramline --transport http https://tramline.example.com/mcp \
  --header "Authorization: Bearer tl_…"
```

- **What agents can do:** read projects, environments, the canvas, a service's full config and its variables (sealed values stay hidden), deployments and logs. They stage services, config and variables, review and deploy them, redeploy or roll back, manage custom domains, add templates, add self-hosted buckets and read their status (`get_bucket`), browse a bucket's objects, upload small ones and delete them (`list_bucket_objects`, `upload_bucket_object`, `delete_bucket_objects`; writing needs the deploy scope), and delete services (a bucket with objects only when told its name). For backups they list a service's volumes and backups (`list_backups`), back up now (`back_up_now`), run a restore drill (`verify_backup`), set the schedule and retention (`set_backup_schedule`), and restore (`restore_backup`; the agent must name the service to confirm, after asking you). For nodes they list the sizes a machine could move to (`list_node_sizes`), restart or resize it (`restart_node`, `resize_node`), cordon a node or make it a build machine (`update_node`), drain it (`drain_node`) and move services between nodes (`move_services`, `list_moves`). Those need a token with the `admin` scope. Adding and removing nodes needs a person signed in.
- **What needs which scope:** staging needs `write`. Deploying, redeploying, restoring a backup, and deleting a service or a domain need `deploy`. Changing, draining, restarting and resizing nodes, and moving services between them, need `admin`. Publishing a domain through the Cloudflare tunnel needs an install admin signed in to Tramline: tokens can only add domains that point at a node directly.
- **The `admin` scope:** nodes belong to the whole install, not one organization, so only install admins can create a token with `admin`. It must expire within 90 days, and stops working as soon as its creator is no longer an install admin. It covers only the node actions above: adding or removing nodes, compute accounts, public access and updating Tramline still need a person signed in, and GitHub Actions can't be given it.
- **Connecting:** the server is stateless Streamable HTTP. It answers POST, and GET with 405, since it pushes nothing.

<p align="center"><img src="docs/images/api-tokens.png" alt="Creating a scoped API token" width="560"></p>

## Everything in the box today

| Area           | What you get                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Canvas**     | Projects and infrastructure (**Nodes**) as live canvases: services, environments, tunnels, provider groups and machines                                |
| **Deploys**    | Docker images or builds from Git (Railpack or Dockerfile), zero-downtime swaps, rollbacks, pre-deploy commands, cron services                          |
| **Networking** | Automatic URLs through a Caddy ingress, custom domains with verified ownership and automatic HTTPS                                                     |
| **Data**       | Postgres, MySQL, Redis and MongoDB templates, persistent volumes, a read-only Postgres data browser, S3-compatible buckets with a key for each service |
| **Templates**  | Whole stacks in one go (Supabase, n8n, Forgejo, Uptime Kuma, or your own saved from an environment), wired up with generated secrets                   |
| **Backups**    | Encrypted backups to a bucket on the canvas or any S3-compatible bucket, with restore drills, including Tramline's own database                        |
| **Security**   | Encrypted secrets, hardened containers, rootless builds, Trivy image scanning, CSP, 2FA and passkeys                                                   |
| **Automation** | REST API, scoped API tokens, an audit log, an MCP server, and GitHub Actions deploys with no stored secrets (OIDC)                                     |

Want the details? [SECURITY.md](SECURITY.md) explains exactly how each protection works.

## Get started

> [!WARNING]
> Tramline is **pre-alpha**. It works well on a single machine today, but expect rough edges and breaking changes. Please don't run production workloads on it yet.

You'll need Node 24, pnpm 10 and Docker (Docker Desktop, OrbStack or Colima).

```bash
git clone https://github.com/JTCorrin/tramline.git && cd tramline
pnpm install
cp apps/web/.env.example apps/web/.env   # set TRAMLINE_SECRET_KEY: openssl rand -base64 32
pnpm dev
```

Open **http://localhost:5173**, create an account, right-click the canvas and deploy your first service. It'll be live at `http://<service>-<id>.localhost` within moments.

When you're ready to connect more machines, open **Nodes** from the account menu (top right). On a fresh install, the Nodes canvas starts with just your **Tramline Control Plane** node:

1. Click **+ Add** (or the **+** button on the Control Plane node, or press <kbd>⌘K</kbd>) and choose **Public Access Tunnel** to link a Cloudflare tunnel (API token → domain dropdown). If Tramline is already reachable on your LAN or has a public `TRAMLINE_AGENT_URL`, you can skip straight to providers or manual machines from the same menu.
2. Once the **Control Plane → Public Access Tunnel** link is connected, click **+** on the tunnel node to add a compute provider (**Proxmox VE**, **AWS**, **AWS Lightsail**, **Azure**, **Google Cloud**, **Hetzner Cloud**, **Lambda**) or a manual Docker host. Each provider appears as a group container holding its pools and machines.
3. Click any node on the canvas to open its inspector (metrics, cordon/drain, mesh, cost, or install admins), or switch to **List** view in the toolbar whenever you want a flat overview.

## Start from a template

A template is a whole stack: its services, volumes, references and generated secrets, wired up. Pick one and it lands on the canvas, ready to review and deploy.

- **A new project:** on **Projects**, click **From a template**.
- **An existing project:** right-click the canvas and choose **Template…**, or press <kbd>⌘K</kbd> and type the template's name. An empty canvas also offers **Start from a template**.

Each template says what it adds (its services, which ones get a public domain or a volume, and about how much memory it reserves) and asks a few questions, like your site's URL. **Add to canvas** stages its services so you can look them over first. **Deploy** adds them and deploys straight away.

The gallery today:

| Template        | What it is                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Supabase**    | Postgres, Auth, the REST API, Realtime, Storage, Edge Functions and Studio, behind its API gateway on one public domain |
| **Convex**      | Self-hosted reactive backend, HTTP actions and dashboard                                                                |
| **n8n**         | Workflow automation, with its own Postgres                                                                              |
| **Forgejo**     | Git hosting with its own Postgres and a CI runner that needs no Docker                                                  |
| **Uptime Kuma** | Uptime monitoring with a status page                                                                                    |

Every image is pinned by digest and scanned like any other. Generated secrets (passwords, keys, signed JWTs) are new in each environment and sealed, so they're never shown, only used. A template can't ask for anything a service you build by hand couldn't: no host mounts and no privileges. Templates can also write config files into a container (Supabase's gateway config and its database setup, say), with `${{ KEY }}` in them filled in from the service's variables when it deploys.

### Your own templates

An environment can be saved as a template for your organization: open the environment menu and choose **Save as template…**. It shows up in the gallery under **Your organization's**, for anyone in the organization to add to another project, and nobody outside it sees it.

- **What goes in:** each service as it would be on the environment's next deploy, with its image pinned to the digest it last ran. Start order, ports, domains, resources and config files come too.
- **No secrets:** sealed variables, and any whose name says they're a credential (a database's password, say), become secrets generated on install, sealed, new for each install. Shared variables a service uses become questions. Unless they're secret, they default to their value here.
- **Left out:** services built from a repository (a template runs images), services that never ran in the environment (there's no digest to pin), and the node a service is pinned to. A service's private networks and TCP allowlist are left out too: an admin opens those again after installing. Volumes come empty.

Saving again with the same id replaces it, one version on. You can also download the result as a `tramline.json`, edit it, and upload it with `POST /templates`. Templates are checked against the same format as the gallery's: images pinned by digest, no host mounts, no privileges. A saved template can't take the id of one of Tramline's own.

The API has `GET /templates`, `POST /projects/:id/templates`, `POST /environments/:id/template` (with `save: true` to keep it), `POST /templates` and `DELETE /templates/:id`. The MCP server has `list_templates`, `add_template` and `save_environment_as_template`.

### Using the Supabase template

Supabase has three addresses, and it helps to keep them apart:

| What                                                        | Where                                        | Used by                                                                                             |
| ----------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **The API** (Auth, REST, Realtime, Storage, Edge Functions) | The `kong` service's public domain           | Your app: it's the URL you give `createClient(url, anonKey)`                                        |
| **Studio**, the dashboard                                   | No public domain: it has no login of its own | You: click **Open** on the `studio` service (see [Open a private service](#open-a-private-service)) |
| **Your app**                                                | Wherever you run it, on Tramline or not      | Your users                                                                                          |

**Site URL** (asked when you install it) is the third one: **your own app**, the one your users sign in to, not Supabase's API or Studio. Auth's emails (confirm your address, reset your password, magic links) send people back there. Keep the default (`http://localhost:3000`) while you try it out, then change `SITE_URL` on the `auth` service and deploy. Put any other addresses Auth may send people to (a staging site, say) in **Other redirect URLs**.

The keys are on the `auth` service: `ANON_KEY` is safe in a browser; `SERVICE_ROLE_KEY` (sealed) bypasses row-level security, so keep it on servers. To give the API a name of your own, publish one on `kong` (see [Reach a service](#reach-a-service)) and deploy: Supabase's URLs follow it.

#### Edge Functions

The `functions` service runs Supabase's edge runtime behind Kong, at `https://<kong's domain>/functions/v1/<name>`, as on Supabase's own platform. It starts with one example, `hello`. `supabase.functions.invoke('hello', { body: { name: 'you' } })` calls it, sending the signed-in user's token or the anon key. A call without either is turned away; list any functions anyone may call (a payment provider's webhook, say) in `FUNCTIONS_WITHOUT_JWT` on `functions`, separated by commas.

Functions get `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_DB_URL`, all on Tramline's private network. Add any secrets of your own as variables on `functions`.

To publish your own functions, keep them in your repository as the Supabase CLI lays them out (`supabase/functions/<name>/index.ts`), and:

1. Add `functions.Dockerfile` next to the `supabase` folder:

   ```dockerfile
   FROM supabase/edge-runtime:v1.79.2
   COPY supabase/functions /home/deno/functions
   ```

2. On the `functions` service, open **Settings → Source** and click **Connect a repository**. Choose the repository and branch.
3. Under **Build**, set **Builder** to Dockerfile and **Dockerfile path** to `functions.Dockerfile`, then deploy.

Every push to that branch then builds and deploys your functions. The router and the `hello` example stay, as Tramline writes them in when the service starts, so don't call one of yours `hello`.

Templates are copied when you install them, so a Supabase project made before Edge Functions were added doesn't have them. If it holds nothing you need, delete the project and install the template again.

## Add machines

Tramline runs on one machine out of the box. To add more, connect a provider and Tramline creates the machines for you. Each one boots, installs Docker and joins on its own. Removing a node deletes its machine. Each guide below stands alone; pick yours.

<details>
<summary><strong>Proxmox VE</strong>: VMs on your own cluster (about 15 minutes)</summary>

<br>

**You need:** shell access to a Proxmox host, and Tramline running where the new VMs can reach it.

**1. Make a cloud-init template.** On the Proxmox host (change `local-lvm` and `vmbr0` if yours differ):

```sh
wget https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2
qm create 9000 --name debian-12-cloud --memory 2048 --cores 2 \
  --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-pci
qm set 9000 --scsi0 local-lvm:0,import-from=$PWD/debian-12-genericcloud-amd64.qcow2
qm set 9000 --ide2 local-lvm:cloudinit --boot order=scsi0 \
  --serial0 socket --vga serial0 --ipconfig0 ip=dhcp
qm resize 9000 scsi0 +30G
qm template 9000
```

**2. Create an API token.** Still on the host:

```sh
pveum role add TramlineProvisioner -privs "VM.Allocate VM.Clone VM.Audit \
  VM.Config.CPU VM.Config.Memory VM.Config.Options VM.Config.HWType VM.Config.Disk \
  VM.PowerMgmt Datastore.AllocateSpace Datastore.Audit Sys.Audit SDN.Use"
pveum user add tramline@pve
pveum aclmod / -user tramline@pve -role TramlineProvisioner
pveum user token add tramline@pve tramline --privsep 0
cat /etc/pve/pve-root-ca.pem
```

Keep the token's value, which is shown once, and the certificate that `cat` prints.

Running this again? Lines that already ran fail with "already exists", which is harmless, but an existing token's value can't be shown again. Replace the token to get a new one, and bring the role's permissions up to date:

```sh
pveum user token remove tramline@pve tramline
pveum user token add tramline@pve tramline --privsep 0
pveum role modify TramlineProvisioner -privs "VM.Allocate VM.Clone VM.Audit \
  VM.Config.CPU VM.Config.Memory VM.Config.Options VM.Config.HWType VM.Config.Disk \
  VM.PowerMgmt Datastore.AllocateSpace Datastore.Audit Sys.Audit SDN.Use"
```

Removing the token disconnects any Tramline account that used it, so update that account's secret too.

**3. Let the VMs reach Tramline.** VMs can't reach `localhost`. Run Tramline on a LAN address (with the dev server, add `--host`), and set `TRAMLINE_AGENT_URL=http://<lan-ip>:5173` in `apps/web/.env`. Clicking the **Tramline Control Plane** node on **Nodes** shows that address.

**4. Connect the account.** On **Nodes**, click **+ Add** (or press <kbd>⌘K</kbd>). If you haven't set up a Cloudflare tunnel, click the **Running on a LAN or already have a public URL?** option at the bottom of the menu, then choose **Proxmox VE**:

| Field            | Value                                                           |
| ---------------- | --------------------------------------------------------------- |
| Proxmox URL      | `https://<host>:8006`, using the name on the host's certificate |
| API token ID     | `tramline@pve!tramline`                                         |
| API token secret | the value from step 2                                           |
| CA certificate   | the PEM from step 2                                             |
| Template VM ID   | `9000`                                                          |

Click **Connect**. Your Proxmox account appears as a provider group on the canvas; click its header to open **Settings → Test connection**. It should say _connected_.

**5. Add a node.** Click **+** (or **Add machine**) inside your Proxmox provider group, name it, pick a host under **Region** and **Small** under **Size**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

Creating it can take a minute or two while Proxmox clones the template. The node appears inside the provider group as _Waiting to enroll_ while it boots, and switches to _online_ once it joins.

**6. Clean up.** Click the machine on the canvas (or right-click it) and choose **Remove**. Tramline destroys the VM. It only ever destroys VMs tagged `tramline`.

**If it goes wrong**

- _The test fails on the certificate:_ the URL's hostname must match the certificate. Try the host's name instead of its IP.
- _Stuck on Waiting to enroll:_ open the VM's console in Proxmox. Usually it got no IP address, or it can't reach the address from step 3.

More: [docs/adapters/proxmox.md](docs/adapters/proxmox.md)

</details>

<details>
<summary><strong>Google Cloud</strong>: Compute Engine VMs (about 10 minutes)</summary>

<br>

**You need:** a Google Cloud project with billing turned on. One `e2-micro` in `us-central1`, `us-east1` or `us-west1` is free.

**1. Turn on Compute Engine.** In the console, go to **APIs & Services → Library**, search for _Compute Engine API_, and click **Enable**. Then do the same for the _Cloud Billing API_, which Tramline reads sizes' prices from. Without it everything else works, but prices show as unknown.

**2. Create a service account key.**

1. Go to **IAM & Admin → Service Accounts → Create service account** and name it `tramline`.
2. Give it two roles: **Compute Instance Admin (v1)** and **Compute Security Admin**.
3. Open the account, then **Keys → Add key → Create new key → JSON**. A file downloads.

**3. Let the VMs reach Tramline.** VMs in a cloud join over the internet, so they need a public address for Tramline. Pick the one that fits:

- **Tramline runs at home or on a private network** (most people): use a Cloudflare tunnel. It needs a domain on Cloudflare; the free plan is fine.
  1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
  2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
  3. Choose a subdomain (e.g. `tramline`) and your domain.
  4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline (e.g. `http://192.168.1.20:3000`). Click **Create tunnel**.
  5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

  _I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

- **Tramline already has a public HTTPS address:** set `TRAMLINE_AGENT_URL=https://<that address>` in `apps/web/.env`, then restart Tramline.

Either way, the **Public Access Tunnel** node (or **Control Plane** inspector) should now show `https://…`.

**4. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Google Cloud**. Load the JSON file into **Service account key (JSON)**. That's the only field you need:

- **Project ID**, **Network**, **Image** and **Disk size** can stay empty or as they are. Tramline takes the project from the key, and uses the `default` network, Ubuntu 24.04 and a 20 GB disk.
- Leave **Open the mesh port** on. It lets your nodes reach each other over Tramline's encrypted WireGuard network (UDP 51820), and opens nothing else.

Click **Connect**, then **Test connection**. Then delete the downloaded file.

**5. Add a node.** Click **+** (or **Add machine**) inside your Google Cloud provider group on the canvas, name it, pick **us-central1** and **e2-micro**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes up to a minute while the cloud creates it. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the console it appears under **Compute Engine → VM instances** with the label `tramline=node`.

**6. Clean up.** Click **Remove** on the node. Tramline deletes the VM and its disk. The firewall rule `tramline-mesh-default` stays; it costs nothing.

**If it goes wrong**

- _"Compute Engine API has not been used":_ do step 1, then wait a minute.
- _Key creation is blocked:_ your organization enforces `iam.disableServiceAccountKeyCreation`. An organization admin can lift it for the project.
- _A zone is out of capacity:_ Tramline tries the region's other zones. If they're all full, pick another region.

More: [docs/adapters/gcp.md](docs/adapters/gcp.md)

</details>

<details>
<summary><strong>Microsoft Azure</strong>: Azure VMs (about 15 minutes)</summary>

<br>

**You need:** an Azure subscription. A new account's first year includes a free `Standard_B1s`.

**1. Register an app.**

1. Go to **Microsoft Entra ID → App registrations → New registration**, name it `tramline`, and click **Register**. It needs no redirect URI.
2. On its overview page, copy the **Application (client) ID** and the **Directory (tenant) ID**.
3. Under **Certificates & secrets → New client secret**, add a secret and copy its **Value**. It's shown once; the _Secret ID_ is not what you want.

**2. Give it access.** Go to **Subscriptions → (yours)**, copy the **Subscription ID**, then open **Access control (IAM) → Add → Add role assignment**. On the **Privileged administrator roles** tab, choose **Contributor**, select the `tramline` app as the member, and save.

**3. Let the VMs reach Tramline.** VMs in a cloud join over the internet, so they need a public address for Tramline. Pick the one that fits:

- **Tramline runs at home or on a private network** (most people): use a Cloudflare tunnel. It needs a domain on Cloudflare; the free plan is fine.
  1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
  2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
  3. Choose a subdomain (e.g. `tramline`) and your domain.
  4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline (e.g. `http://192.168.1.20:3000`). Click **Create tunnel**.
  5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

  _I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

- **Tramline already has a public HTTPS address:** set `TRAMLINE_AGENT_URL=https://<that address>` in `apps/web/.env`, then restart Tramline.

Either way, the **Public Access Tunnel** node (or **Control Plane** inspector) should now show `https://…`.

**4. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Microsoft Azure**, and fill in the tenant ID, client ID, client secret and subscription ID. That's all you need:

- **Resource group**, **Image** and **Disk size** can stay as they are: a `tramline` group (created for you), Ubuntu 24.04 and a 30 GB disk.
- Leave **Open the mesh port** on. It lets your nodes reach each other over Tramline's encrypted WireGuard network (UDP 51820), and opens nothing else.

Click **Connect**, then **Test connection**.

**5. Add a node.** Click **+** (or **Add machine**) inside your Azure provider group on the canvas, name it, pick a region such as **eastus (East US)** and the **Standard_B1s** size, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes up to a minute while the cloud creates it. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the portal, everything is in the resource group `tramline`.

**6. Clean up.** Click **Remove** on the node. Tramline deletes the VM, its disk, network interface and public IP. The region's network and security group stay; they cost nothing.

**If it goes wrong**

- _"not registered to use namespace":_ under **Subscription → Resource providers**, register **Microsoft.Compute** and **Microsoft.Network**.
- _Authorization failed:_ the role assignment in step 2 is missing, or hasn't applied yet. It can take a few minutes.
- _Quota or SKU not available:_ pick another size or region, or request more under **Subscription → Usage + quotas**.

More: [docs/adapters/azure.md](docs/adapters/azure.md)

</details>

<details>
<summary><strong>Amazon Web Services</strong>: EC2 instances (about 10 minutes)</summary>

<br>

**You need:** an AWS account. A `t3.micro` is free-tier eligible.

**1. Create a policy.** Go to **IAM → Policies → Create policy → JSON**. Paste [this policy](docs/adapters/aws.md#2-an-access-key) and name it `tramline-nodes`. It lets the key start and terminate only instances tagged `tramline=node`, and read AWS's price list and spot prices (without `pricing:GetProducts`, sizes show no price; without `ec2:DescribeSpotPriceHistory`, no spot price). For spot instances, the account also needs the `AWSServiceRoleForEC2Spot` role once ([how](docs/adapters/aws.md)).

**2. Create a user and key.**

1. Go to **IAM → Users → Create user**, name it `tramline`, give it no console access, and attach `tramline-nodes`.
2. Open the user, then **Security credentials → Create access key → Application running outside AWS**.
3. Copy the **access key ID** and the **secret access key**. The secret is shown once.

**3. Let the instances reach Tramline.** Instances in a cloud join over the internet, so they need a public address for Tramline. Pick the one that fits:

- **Tramline runs at home or on a private network** (most people): use a Cloudflare tunnel. It needs a domain on Cloudflare; the free plan is fine.
  1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
  2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
  3. Choose a subdomain (e.g. `tramline`) and your domain.
  4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline (e.g. `http://192.168.1.20:3000`). Click **Create tunnel**.
  5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

  _I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

- **Tramline already has a public HTTPS address:** set `TRAMLINE_AGENT_URL=https://<that address>` in `apps/web/.env`, then restart Tramline.

Either way, the **Public Access Tunnel** node (or **Control Plane** inspector) should now show `https://…`.

**4. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Amazon Web Services**, and enter the key ID and secret. That's all you need:

- **Disk size** can stay at 20 GB.
- Leave **Open the mesh port** on. It lets your nodes reach each other over Tramline's encrypted WireGuard network (UDP 51820), and opens nothing else.

Click **Connect**, then **Test connection**.

**5. Add a node.** Click **+** (or **Add machine**) inside your AWS provider group on the canvas, name it, pick a region such as **us-east-1** and **t3.micro**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes up to a minute while the cloud creates it. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the console it appears under **EC2 → Instances** with the tag `tramline=node`.

**6. Clean up.** Click **Remove** on the node. Tramline terminates the instance, which deletes its disk. The security group `tramline-mesh` stays; it costs nothing.

**If it goes wrong**

- _"isn't authorized" (UnauthorizedOperation):_ the policy isn't attached to the user, or was changed.
- _Region not offered:_ only regions enabled for the account appear. Enable more under **Account → AWS Regions**.
- _vCPU limit exceeded:_ new accounts have a small quota. Pick a smaller size, or request more under **Service Quotas → Amazon EC2**.
- _No default VPC:_ recreate it under **VPC → Your VPCs → Actions → Create default VPC**.

More: [docs/adapters/aws.md](docs/adapters/aws.md)

</details>

<details>
<summary><strong>AWS Lightsail</strong>: small instances at a fixed monthly price, traffic included (about 10 minutes)</summary>

<br>

**You need:** an AWS account. The smallest size with an IPv4 address, `nano_3_0`, is $5 a month (512 MB, 2 vCPUs, 1 TB of traffic), billed by the hour.

**1. Create a policy.** Go to **IAM → Policies → Create policy → JSON**. Paste [this policy](docs/adapters/lightsail.md#2-an-access-key) and name it `tramline-lightsail`. It lets the key create instances only with the tag `tramline=node`, and delete or open ports only on instances with that tag.

**2. Create a user and key.**

1. Go to **IAM → Users → Create user**, name it `tramline-lightsail`, give it no console access, and attach `tramline-lightsail`.
2. Open the user, then **Security credentials → Create access key → Application running outside AWS**.
3. Copy the **access key ID** and the **secret access key**. The secret is shown once.

**3. Let the instances reach Tramline.** Instances in a cloud join over the internet, so they need a public address for Tramline. Pick the one that fits:

- **Tramline runs at home or on a private network** (most people): use a Cloudflare tunnel. It needs a domain on Cloudflare; the free plan is fine.
  1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
  2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
  3. Choose a subdomain (e.g. `tramline`) and your domain.
  4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline (e.g. `http://192.168.1.20:3000`). Click **Create tunnel**.
  5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

  _I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

- **Tramline already has a public HTTPS address:** set `TRAMLINE_AGENT_URL=https://<that address>` in `apps/web/.env`, then restart Tramline.

Either way, the **Public Access Tunnel** node (or **Control Plane** inspector) should now show `https://…`.

**4. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **AWS Lightsail**, and enter the key ID and secret. Click **Connect**, then **Test connection**.

**5. Add a node.** Click **+** (or **Add machine**) inside your Lightsail provider group on the canvas, name it, pick a region such as **us-east-1 (Virginia)** and **Nano (nano_3_0)**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes a minute or two: Tramline waits for the instance to run, then closes every port but UDP 51820 (Tramline's encrypted WireGuard network). The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the Lightsail console it appears under **Instances** with the tag `tramline=node`.

**6. Clean up.** Click **Remove** on the node. Tramline deletes the instance and its disk. The key pair `tramline-no-login` stays; it holds only a public key, and costs nothing.

**If it goes wrong**

- _"not authorized to perform: lightsail:…":_ the policy isn't attached to the user, or was changed.
- _"can't use Lightsail in … yet":_ enable the region under **Account → AWS Regions**, or pick another.
- _"No availability zone … can run":_ that size is out of capacity in the region. Pick another size or region.
- _"The key pair tramline-no-login … wasn't created by Tramline":_ delete or rename that key pair under **Lightsail → Account → SSH keys**, then try again.

More: [docs/adapters/lightsail.md](docs/adapters/lightsail.md)

</details>

<details>
<summary><strong>Hetzner Cloud</strong>: cloud servers in Europe, the US and Singapore (about 5 minutes)</summary>

<br>

**You need:** a Hetzner Cloud account. There's no free tier, but a `cx23` costs a few euros a month, billed by the hour.

**1. Create a token.** In the [Hetzner Console](https://console.hetzner.com/), create a project named `tramline` (or open one you have). Go to **Security → API tokens → Generate API token**, choose **Read & Write**, and copy the token. It's shown once.

**2. Let the servers reach Tramline.** Servers in a cloud join over the internet, so they need a public address for Tramline. Pick the one that fits:

- **Tramline runs at home or on a private network** (most people): use a Cloudflare tunnel. It needs a domain on Cloudflare; the free plan is fine.
  1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
  2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
  3. Choose a subdomain (e.g. `tramline`) and your domain.
  4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline (e.g. `http://192.168.1.20:3000`). Click **Create tunnel**.
  5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

  _I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

- **Tramline already has a public HTTPS address:** set `TRAMLINE_AGENT_URL=https://<that address>` in `apps/web/.env`, then restart Tramline.

Either way, the **Public Access Tunnel** node (or **Control Plane** inspector) should now show `https://…`.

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

More: [docs/adapters/hetzner.md](docs/adapters/hetzner.md)

</details>

<details>
<summary><strong>DigitalOcean</strong>: Droplets in the Americas, Europe, Asia and Australia (about 5 minutes)</summary>

<br>

**You need:** a DigitalOcean account. There's no free tier, but the smallest Droplet costs $4 a month, billed by the second.

**1. Create a token.** In the [DigitalOcean control panel](https://cloud.digitalocean.com/), go to **API → Tokens → Generate New Token**. Name it `tramline`, and choose **Full Access** (or the custom scopes listed in the guide below). Copy the token. It's shown once.

**2. Let the Droplets reach Tramline.** Droplets join over the internet, so they need a public address for Tramline: a Cloudflare tunnel (**Public Access Tunnel** on **Nodes**) when Tramline runs at home, or `TRAMLINE_AGENT_URL` when it already has a public HTTPS address. The Hetzner Cloud steps above walk through both.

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

More: [docs/adapters/digitalocean.md](docs/adapters/digitalocean.md)

</details>

<details>
<summary><strong>Vultr</strong>: small cloud instances in 30-odd regions (about 5 minutes)</summary>

<br>

**You need:** a Vultr account with a payment method. Sizes with a public IPv4 address start at a few dollars a month, billed by the hour up to that.

**1. Create an API key.** In the [Vultr customer portal](https://my.vultr.com/), open **Account → API**, enable the API, and copy the key. Under **Access Control** on the same page, allow only the public address Tramline connects from (e.g. `198.51.100.7/32`): a Vultr key can do anything your account can, so this is how you keep it from working anywhere else.

**2. Let the instances reach Tramline.** Instances in a cloud join over the internet, so they need a public address for Tramline. Pick the one that fits:

- **Tramline runs at home or on a private network** (most people): use a Cloudflare tunnel. It needs a domain on Cloudflare; the free plan is fine.
  1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
  2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
  3. Choose a subdomain (e.g. `tramline`) and your domain.
  4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline (e.g. `http://192.168.1.20:3000`). Click **Create tunnel**.
  5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

  _I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

- **Tramline already has a public HTTPS address:** set `TRAMLINE_AGENT_URL=https://<that address>` in `apps/web/.env`, then restart Tramline.

Either way, the **Public Access Tunnel** node (or **Control Plane** inspector) should now show `https://…`.

**3. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Vultr**, and paste the key. Click **Connect**, then **Test connection**.

**4. Add a node.** Click **+** (or **Add machine**) inside your Vultr provider group on the canvas, name it, pick a region such as **ewr (New Jersey)** and a size such as **vc2-1c-1gb**, then **Create machine**. Sizes show their hourly price and the traffic they include a month; the IPv6-only sizes aren't offered, because nodes need IPv4. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes up to a minute while Vultr creates the instance. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the portal it appears under **Compute** with the tag `tramline`, in the firewall group `tramline-mesh`, which lets in only UDP 51820 for Tramline's encrypted WireGuard network. Vultr gives it a root password, as it does every instance; Tramline doesn't keep it, and the instance locks it as it boots.

**5. Clean up.** Click **Remove** on the node. Tramline deletes the instance, and billing stops. The firewall groups `tramline-mesh` and `tramline-edge` stay; they cost nothing.

**If it goes wrong**

- _"rejected the API key":_ copy the whole key again, and check **Access Control** lets in the address Tramline connects from.
- _"reached a Vultr limit":_ new accounts have a spending limit and a cap on instances. Pick a smaller size, or ask Vultr to raise the limit.
- _"firewall group … wasn't created by Tramline":_ you have a group with that name already. Rename it, then try again.

More: [docs/adapters/vultr.md](docs/adapters/vultr.md)

</details>

<details>
<summary><strong>Linode (Akamai Cloud)</strong>: budget VPSes in the Americas, Europe and Asia-Pacific (about 5 minutes)</summary>

<br>

**You need:** a Linode account with a payment method. There's no free tier, but a Nanode (1 vCPU, 1 GB) costs $5 a month, billed by the hour, with 1 TB of traffic out included.

**1. Create a token.** In [Cloud Manager](https://cloud.linode.com/), open your profile menu (top right) → **API Tokens** → **Create a Personal Access Token**. Name it `tramline`, pick an expiry, set **Linodes** and **Firewalls** to **Read/Write** and everything else to **No Access**, then **Create Token** and copy it. It's shown once.

**2. Let the Linodes reach Tramline.** Linodes join over the internet, so they need a public address for Tramline. Pick the one that fits:

- **Tramline runs at home or on a private network** (most people): use a Cloudflare tunnel. It needs a domain on Cloudflare; the free plan is fine.
  1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
  2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
  3. Choose a subdomain (e.g. `tramline`) and your domain.
  4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline (e.g. `http://192.168.1.20:3000`). Click **Create tunnel**.
  5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

  _I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

- **Tramline already has a public HTTPS address:** set `TRAMLINE_AGENT_URL=https://<that address>` in `apps/web/.env`, then restart Tramline.

Either way, the **Public Access Tunnel** node (or **Control Plane** inspector) should now show `https://…`.

**3. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Linode**, and paste the token.

Click **Connect**, then **Test connection**.

**4. Add a node.** Click **+** (or **Add machine**) inside your Linode provider group on the canvas, name it, pick a region such as **us-east (Newark, NJ)** and a size such as **Nanode 1GB**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

The node shows _Waiting to enroll_ for a few minutes while the Linode boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In Cloud Manager it appears under **Linodes** with the tag `tramline`, behind the Cloud Firewall `tramline-mesh`, which lets in only UDP 51820 for Tramline's encrypted WireGuard network. Its root password is random, never kept, and locked, and password sign-in over SSH is off.

**5. Clean up.** Click **Remove** on the node. Tramline deletes the Linode, and billing stops. The firewalls `tramline-mesh` and `tramline-edge` stay; they cost nothing.

**If it goes wrong**

- _"rejected the personal access token":_ copy the whole token again, or create a new one; check it hasn't expired.
- _"needs Read/Write for Linodes and Firewalls":_ create a token with both scopes, and edit the account.
- _"needs configuration-profile interfaces":_ under **Account → Settings**, let new Linodes use configuration-profile interfaces, not only Linode interfaces.
- _A region is missing:_ only regions with the Metadata service (which cloud-init needs) and Cloud Firewalls are listed.

More: [docs/adapters/linode.md](docs/adapters/linode.md)

</details>

<details>
<summary><strong>Lambda</strong>: GPU instances (about 10 minutes)</summary>

<br>

**You need:** a Lambda Cloud account with a payment method. There's no free tier: GPU instances cost from about $0.50 to over $20 an hour while they run, and Tramline shows the price of each size.

**1. Create an API key.** In the Lambda Cloud dashboard, go to **API keys**, create a key named `tramline`, and copy it. It's shown once.

**2. Let the instances reach Tramline.** Instances in a cloud join over the internet, so they need a public address for Tramline. Pick the one that fits:

- **Tramline runs at home or on a private network** (most people): use a Cloudflare tunnel. It needs a domain on Cloudflare; the free plan is fine.
  1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
  2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
  3. Choose a subdomain (e.g. `tramline`) and your domain.
  4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline (e.g. `http://192.168.1.20:3000`). Click **Create tunnel**.
  5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

  _I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

- **Tramline already has a public HTTPS address:** set `TRAMLINE_AGENT_URL=https://<that address>` in `apps/web/.env`, then restart Tramline.

Either way, the **Public Access Tunnel** node (or **Control Plane** inspector) should now show `https://…`.

**3. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Lambda**, and paste the key. That's all you need:

- Leave **Open the mesh port** on. It adds one rule to your Lambda firewall allowing UDP 51820, so your nodes can reach each other over Tramline's encrypted WireGuard network. Lambda's firewall rules apply to all your instances; the rules you already have stay.

Click **Connect**, then **Test connection**.

**4. Add a node.** Click **+** (or **Add machine**) inside your Lambda provider group on the canvas, name it, pick a region, and pick a size such as **gpu_1x_a10**. Only sizes Lambda has free in that region right now are listed, with their GPU and hourly price. Then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

The node shows _Waiting to enroll_ while the instance boots, and moves to the node list once it joins. GPU instances can take longer to boot than small VMs, but Lambda's image already has the NVIDIA driver, Docker and the NVIDIA container toolkit, so nothing big is installed. If it's still waiting after 15 minutes, check that the tunnel says **Connected**. In the Lambda dashboard it appears under **Instances** with the node's name.

**5. Clean up.** Click **Remove** on the node. Tramline terminates the instance, and billing stops. The SSH key `tramline-no-login` and the firewall rule stay; they cost nothing.

**If it goes wrong**

- _No sizes listed:_ Lambda has nothing free in that region right now. Try another region, or later.
- _"none of that size free":_ the size filled up between listing and launching. Pick another size or region.
- _Billing address or account inactive:_ finish setting up billing in the Lambda dashboard.
- _"can't change firewall rules":_ the key's role can't manage the firewall. Use a key that can, or turn off **Open the mesh port**.

More: [docs/adapters/lambda.md](docs/adapters/lambda.md)

</details>

## Grow and shrink automatically

On **Nodes**, click **New pool** inside a provider group (or via **+ Add** / <kbd>⌘K</kbd>) and pick a compute account, a region and a size, with a minimum and a maximum. **Add a size** gives it up to five: when a deployment has nowhere to run, the pool creates a machine of the cheapest size that fits it, so small services get small machines and a big one still gets room. Once a machine has run nothing for 15 minutes, it's destroyed. A pool can serve every environment or just one, and a monthly cap keeps it from growing past what you want to spend. Tramline shows the cost and asks before a pool can grow.

## Compare where to run something

On **Nodes**, click **Compare prices** in the toolbar to open **Where should this run?**: enter what a workload needs (vCPUs, memory, GPUs, architecture) and see where it fits. Nodes with room come first, since they cost nothing more. After them come machine sizes from every compute account, ranked by monthly price, with spot prices if you ask for them. Say how much traffic it sends out a month and each size's price includes what its provider charges for that, at the provider's first-tier rate without free allowances (Hetzner doesn't give a rate, so its sizes say "+ traffic"). Add the regions you want to compare; regions your node pools use are always included. Prices come from each provider (AWS's Price List, Google's Cloud Billing catalog, Azure's Retail Prices, Hetzner's and Lambda's APIs) and are refreshed daily. **Create node** on any size makes that machine, after saying what it costs.

### What services cost

The top of a project shows about what the environment's running services cost a month; click it for each service. A service's cost is its part of each node it runs on: the larger of the CPU, memory and GPUs it reserves there (its requests, or else its memory limit), over what the node has, times what the node costs. A service that reserves nothing is free on a node it shares, so set requests on services to see what they cost.

A machine a compute account created is priced from its provider's price for its size. For any other machine, like a box at home or a Proxmox VM, an install admin enters what it costs a month on **Nodes**. An entered cost also overrides a provider's list price, say for a discount.

Tramline also adds up what each node and service has cost as time passes, every few minutes, and shows what's been spent this month (UTC) beside the estimate, and on each node. It counts only while Tramline runs, at each node's cost at the time, so it's a close estimate rather than your provider's bill. Services that have stopped still count toward their environment's month. Daily figures are kept for 400 days.

### Spot machines

Spot machines (GCP Spot VMs, Azure Spot VMs, AWS spot instances) cost much less, but the provider can take them back at short notice. To use them:

1. In a service's **Settings → Deploy**, turn on **Spot machines** for services that can stop and start elsewhere: web servers, workers, anything without a volume. Services with a volume never run on spot machines.
2. On **Nodes**, create a node pool and turn on **Spot machines**. It's priced and capped at the spot price.

A spot pool's machines take only services that allow spot, and services that allow spot use spot machines first. When a provider takes a machine back, Tramline moves its services as soon as the provider gives notice (two minutes ahead on AWS, about 30 seconds on Google Cloud and Azure), or within a couple of minutes of it going quiet otherwise. It moves the machine's services to other nodes, the pool adds a replacement, and the old node is removed once it's empty. **Create node** in **Where should this run?** also makes a spot machine when you compared spot prices.

## Run on GPUs

In a service's **Settings → Deploy**, set **GPUs** to how many each replica needs. Optionally add part of a **GPU model** (`A100`, `H100`) and the least **GPU memory** each must have. The service then runs only on a node with that many matching GPUs free. Each replica gets its own, and the container sees only those (check with `nvidia-smi` in its shell). Until a node has them free, the deployment waits and says what for.

GPUs come from a node with NVIDIA GPUs and the NVIDIA container toolkit, such as a [Lambda](#add-machines) instance. The Nodes page shows each node's GPUs and how many are in use, and warns when a node has GPUs Docker can't use. A node pool with a GPU size grows only for work that asks for its GPUs, so a busy CPU service never starts an expensive machine.

## Run something before each deploy

A service's **Pre-deploy command** (**Settings → Deploy**) runs once for each deploy, before any of its replicas start: database migrations are the usual one. For example, with Supabase's CLI and `DATABASE_URL` set as a variable:

```sh
npx supabase db push --db-url "$DATABASE_URL" --yes
```

- **It runs in the new version:** the image just built or pulled, with the service's variables, on its private network, in a shell as a start command does. It doesn't get the service's volume, which the version still running may be using.
- **The deploy goes ahead only if it exits 0.** If it fails, or runs for more than 30 minutes, nothing is deployed and the version before keeps running, even for a service with a volume, which keeps serving until the command has succeeded. Its output is in the deploy's logs.
- **Once per deploy, one deploy at a time:** however many replicas the service has, and while one deploy's command runs, a newer deploy of the service waits for it, so two versions' migrations never run together.

## Builds and memory

A build runs on the node its service will run on, with the memory that node has left: what's free once the system and the services' memory requests or limits have their share, up to 4 GB (`TRAMLINE_BUILD_MEMORY_MB` on an agent lowers that). While it builds, that memory is held, so other work that needs memory goes elsewhere and a second build waits its turn. A build that runs out says so in its deployment; build on a node with more memory free, or make the build use less (for Node, `NODE_OPTIONS=--max-old-space-size=1024`).

## The image registry

With two or more nodes, Tramline keeps the images it builds in a registry on one of them, so any node can run a service without building it again: draining a node, pinning a service elsewhere or spreading its replicas just pulls the image. It's picked for you (the node next to Tramline, if it's in the mesh) and shown as **Registry** on its node; **Settings → Image registry** on another node moves it there, starting empty, so a service whose image was only in the old one builds once more the next time it moves.

Each node signs in to it with its own password, which Tramline makes and keeps encrypted. Any node can pull the install's images, but a node can only push the images it's building. It isn't backed up, since every image in it can be built again, and once a day it removes images no deployment in each service's last 50 can roll back to.

## Move services between nodes

Install admins can move services from one node to another, for instance off a small machine that keeps running out of memory. On **Nodes**, open a node and click **Move services**: pick a node to move to and the services to move, and it shows each one's data, about how long it'd be down, and anything in the way, such as the target's free memory, disk or GPUs. From the API, ask the same with a dry run (`POST /api/v1/nodes/<from>/move` with `{"to": "<node>", "dryRun": true}`, or the MCP tool `move_services`). Without `services`, everything on the node moves. Afterwards the services are pinned to the new node.

- **Services without data** move with no downtime: the new deployment starts on the target before the old one stops, and pulls its image from the registry.
- **Services with data** (a volume, such as a database) are stopped while their data is copied straight from one node to the other over the mesh, about a minute per 2 GB; it never passes through Tramline. The copy is checked at both ends before the service starts on the new node.
- **If anything goes wrong**, the service starts again where it was, from its data there, which nothing changed. The old node keeps its copy of the data for a day after a move, then deletes it.
- **Draining** a node can also move what draining alone leaves behind (services with data, and pinned ones) to a node you choose: turn on **Also move services with data** when you drain, or `POST /api/v1/nodes/<id>/drain` with `{"moveTo": "<node>"}`.

The node shows its moves and how far each copy has got (`GET /api/v1/nodes/<id>/moves`, MCP `list_moves`).

## Build machines

Each node's **Settings → Builds** says what it does with builds from source:

- **Builds its services** (the default): it builds what runs on it.
- **Build machine**: it builds every service and runs nothing else. The image goes through the image registry to whichever node runs it, and the deployments list says where it was built.
- **Never builds**: its services are built on another node and pulled, so a build never competes with them for memory. Good for a small machine. A node that builds but has no memory left for a build gets the same treatment.

A node pool can be made of build machines (**Build machines** when you create it): it adds a machine when builds are waiting and removes it once idle. Build machines need the image registry, so at least two nodes in the mesh.

## Grow a node's disk

Each node's inspector on **Nodes** shows how full its disk is; Tramline warns when one passes 90%. Its agent keeps the build cache to a tenth of the disk (less once it's 85% full) and removes images nothing has used for a day, but images, builds and volumes still need room.

On a machine Tramline created on GCP, click **Resize** beside the disk, choose a size and confirm: the provider grows the disk, and the machine restarts so Ubuntu can use the room, so its services are down for a minute or two. Disks only grow. Elsewhere, grow the disk with your provider and restart the machine. New cloud machines get 40 GB unless you change **Disk size (GB)** on the compute account; templates say about how much disk their images take.

## Restart a node's machine

A node that runs out of memory or hangs goes **offline**, and its services stop answering. On a machine Tramline created, click the node on **Nodes** to open its inspector: an offline node offers **Restart machine** at the top, and any node has **Restart** beside **Drain**. The provider restarts it the way a reset button would, without waiting for a hung OS to shut down, and a stopped machine is started instead. The node shows **Restarting** until its agent connects again, usually within a minute or two; its services then come back by themselves. If it isn't back within 15 minutes, the inspector says so.

- **Where:** AWS, AWS Lightsail, Azure, DigitalOcean, Google Cloud, Hetzner, Lambda, Linode, Proxmox and Vultr. On a machine you enrolled yourself, restart it where it runs.
- **Its address:** a machine that was stopped and started may come back with a new public IP (on Google Cloud with an ephemeral IP, on AWS without an Elastic IP). Tramline asks the provider each time a node's agent starts, and the mesh follows the new address. A mesh endpoint you set under the node's **Settings** stays as you set it.
- **Permissions:** the AWS and Lightsail guides' policies include the restart actions; a key made from an older version of them needs `ec2:RebootInstances` and `ec2:StartInstances` (AWS), or `lightsail:RebootInstance` and `lightsail:StartInstance` (Lightsail), on instances tagged `tramline=node`.

## Change a node's size

A node that keeps running out of memory may need a bigger machine. On a machine Tramline created, click the node on **Nodes** and click **Change size**. The dialog lists the sizes of the machine's region with their monthly prices. Sizes it can't move to are greyed out, with the reason. Pick one and click **Change size**. The provider stops the machine, changes its size and starts it again, so its services are down for a few minutes and then come back by themselves. The node shows **Changing size** until its agent connects again, and from then on its price is the new size's.

| Provider     | What changes                                                       | Smaller sizes                | Public IP                  |
| ------------ | ------------------------------------------------------------------ | ---------------------------- | -------------------------- |
| Google Cloud | machine type                                                       | yes                          | may change (ephemeral IP)  |
| AWS          | instance type                                                      | yes                          | may change (no Elastic IP) |
| Hetzner      | server type; the disk stays as it is                               | yes, if the disk fits        | stays                      |
| DigitalOcean | CPU and memory; the disk stays as it is                            | yes, if the disk fits        | stays                      |
| Linode       | plan; the disks stay, and Linode moves the machine to another host | yes, if the disks fit        | stays                      |
| Vultr        | plan, disk included                                                | no: Vultr only upgrades      | stays                      |
| Proxmox      | cores and memory                                                   | yes, up to what its host has | stays                      |

- **Where you can't:** AWS Lightsail, Azure and Lambda machines, spot machines, GPU machines and a pool's machines keep their size. Add a node of the size you want, move the services to it (pin them, or drain the old node), then remove the old node. A pool's sizes are changed on the pool.
- **Its address:** when the public IP changes, Tramline points the mesh at the new one as the agent reconnects. Update any DNS records that point at the machine yourself.
- **Permissions:** AWS needs `ec2:StopInstances`, `ec2:StartInstances` and `ec2:ModifyInstanceAttribute` on instances tagged `tramline=node`; the AWS guide's policy has them.

## Update Tramline

Tramline updates itself from its [GitHub releases](https://github.com/JTCorrin/tramline/releases). Twice a day it asks GitHub for the latest one. When there's a newer release than it runs, install admins see it on **Nodes**: click the **Tramline Control Plane** node, and the bar at the top says **0.2.0 is available**, with a link to what's new. Click **Update**.

- **What happens:** the agent next to Tramline (the `local` node, which Docker Compose runs beside it) pulls the release's images, pinned by digest. It stops Tramline, copies its database aside (to `backups/before-<version>-<time>/` in its data volume), and starts the new version in its place with the same settings. Then it updates itself to the release's agent.
- **How long:** Tramline can't be reached for a minute or two while it restarts; deployments keep running. The page reloads on the new version once it answers.
- **If it goes wrong:** if the new version isn't healthy within 5 minutes, the agent puts the database copy back and starts the old version again. The bar says what the new version logged.
- **What it needs:** Tramline running a release (a build of main, or `pnpm dev`, isn't offered one), in Docker Compose with its agent, as `docker-compose.yml` sets it up. Leave `TRAMLINE_IMAGE` and `TRAMLINE_AGENT_IMAGE` unset, so `docker compose up` later runs the same release.
- **Checks:** `TRAMLINE_UPDATES` names the repository releases come from (default `JTCorrin/tramline`), or `off` stops the checks; they're the only requests Tramline makes to GitHub unprompted, and say nothing but its version.

## Update a node's agent

Agents keep themselves up to date with the latest release. Every 6 hours Tramline asks each node's agent to pull its image (`tramline-agent:latest`, which moves with each release) again, and the agent restarts only if there's a newer one. Deployments keep running; the mesh and TCP proxies on the node restart with it, which takes a few seconds. Nodes update one at a time, and never while a build or backup runs on them. If a node goes offline within an hour of updating, the others wait, so a broken image doesn't reach every node.

To update a node now, click it on **Nodes** to open its inspector and click **Update agent**. Set `TRAMLINE_AGENT_UPDATE_HOURS` to check more or less often, or to `0` to update only from that button.

Agents installed before November 2026 can't update themselves yet. Run this once on the machine, and the button works from then on:

```sh
curl -fsSL <your Tramline URL>/install.sh | sudo sh -s -- --update
```

## Store files in a bucket

A **Bucket** (from **⌘K**, or right-click → **Bucket**) is S3-compatible object storage on the canvas, one bucket in each environment. It lives in one of two places, chosen when you add it:

- **Self-hosted:** [Garage](https://garagehq.deuxfleurs.fr), pinned by digest, running on one of your nodes with its data on a volume. This is what everyone gets, and what install admins get when no compute account can make buckets.
- **On a compute account's object storage,** in a region you pick: install admins see **Where it lives** when they add one. So far: [AWS S3](docs/adapters/aws.md#buckets-optional), [Google Cloud Storage](docs/adapters/gcp.md#buckets-optional) [DigitalOcean Spaces](docs/adapters/digitalocean.md#buckets-optional) and [Linode Object Storage](docs/adapters/linode.md#buckets-optional) (each at least $5 a month once an account has a bucket), [Lightsail](docs/adapters/lightsail.md#buckets-optional) (from $1 a month per bucket) and [Hetzner Object Storage](docs/adapters/hetzner.md#buckets-optional) (€6.49 a month once an account has a bucket).

Reference it from a service like a database:

```
S3_ENDPOINT=${{ Bucket.S3_ENDPOINT }}
S3_BUCKET=${{ Bucket.S3_BUCKET }}
S3_REGION=${{ Bucket.S3_REGION }}
S3_FORCE_PATH_STYLE=${{ Bucket.S3_FORCE_PATH_STYLE }}
AWS_ACCESS_KEY_ID=${{ Bucket.S3_ACCESS_KEY_ID }}
AWS_SECRET_ACCESS_KEY=${{ Bucket.S3_SECRET_ACCESS_KEY }}
```

- **Each service gets a key of its own,** made when it deploys (the deployment shows "Getting credentials" until the key is ready), able to read and write that one bucket and nothing else. It's secret: masked in logs and never shown. Once no deployment of the service uses it and its containers have stopped, it's revoked.
- **Except where the provider can't:** Lightsail allows two keys per bucket, so a bucket's services **share one key** (still limited to that bucket), revoked once none of them uses it. Hetzner makes keys only in its console, each reaching every bucket in a project, so **every service using a bucket on a Hetzner account shares the one key you paste into the account**, and it reaches all of that project's buckets: give Tramline a Hetzner project of its own. Where this applies, the dialog that places the bucket and its **Bucket** tab say so.
- **Buckets are private:** there's no public access. A self-hosted bucket's endpoint is only on the environment's private network, addressed by path (`S3_FORCE_PATH_STYLE` is `true`); a provider's is its public S3 endpoint, which only the bucket's keys get into.
- **Encryption at rest:** AWS (SSE-S3), Google Cloud, DigitalOcean and Lightsail encrypt every object. Linode doesn't say it does, and Hetzner doesn't by default, so Tramline shows their buckets as unencrypted. **A self-hosted bucket isn't encrypted by Garage:** objects are as safe as the node's disk. Use nodes with encrypted disks, or encrypt in your app, for anything sensitive.
- **A new environment gets a new, empty bucket.** Deleting a bucket that holds objects asks you to type its name; its objects go with it.
- Its panel's **Bucket** tab shows where it lives, its endpoint, roughly what it holds and which services have keys.
- **Its objects:** the **Objects** tab lists a bucket a folder at a time, downloads objects, and uploads (up to 8 MiB each) and deletes them. It uses a key of Tramline's own to that bucket, made the first time someone browses it (like a service's, so the tab waits a moment) and revoked a day after anyone last did. A provider's bucket is reached from the control plane, and downloads come straight from the provider by a five-minute link. A self-hosted bucket's requests are signed by the control plane and sent by the agent of the node running its Garage, from a small relay container on that environment's network (the agent's own image, with no capabilities, listening on nothing, removed once idle), so the control plane never connects to a node; downloads from it are up to 8 MiB too. Use an S3 client for bigger objects. The control plane accepts request bodies up to 12 MB for this (`BODY_SIZE_LIMIT` changes it).
- **What it costs:** a provider bucket's **Bucket** tab shows about what it costs a month for what it holds now, from its adapter's price table (looked up once a day): the provider's flat charge (Lightsail's per bucket; DigitalOcean's, Linode's and Hetzner's per account, split between the buckets Tramline has there) and storage past what that includes. Traffic out is priced but not counted, since Tramline can't see it; nor are requests or tax. The bucket also shows in the environment's cost, and its spend adds up like a service's. A self-hosted bucket costs nothing beyond its node: Garage's part of the node is counted like any container's.
- **For backups:** in **Settings → Backups**, choose **On a canvas** to send the organization's backups to one of its bucket services, instead of a bucket you set up by hand. Tramline makes a key of its own to it, and won't delete the bucket (or its environment or project) while backups go there. Backups are still encrypted on the node, and nodes still get only short-lived links to single files. A provider's bucket is reached from the node directly. A self-hosted bucket is reached from the node's relay container on the bucket's environment network: Garage itself on the same node, or over the mesh from another (nodes with the organization's volumes join that network for it). A self-hosted bucket on the same node as a volume puts the volume's backups on the machine they protect, so the volume's **Backups** tab warns about it: choose a bucket on another node, or a provider's. Nodes need an agent that can relay (an older one says so, and its scheduled backups wait for the update).

## Reach a service

Each service in an environment can be reached in a few ways:

- **From other services:** its private name, `<service>.<environment>.tramline.internal`, on its port. Use a reference rather than typing it: `${{ api.TRAMLINE_PRIVATE_DOMAIN }}`. Nothing outside the environment can reach it.
- **A generated public domain:** in **Settings → Networking**, give the service a **port** and turn on **Public domain**. It's served at `<service>-<id>.<base domain>`, over HTTPS once `TRAMLINE_BASE_DOMAIN` is a real domain pointed at your edge nodes. Without one, it's a `*.localhost` name that only works on the machine Tramline runs on.
- **A domain of your own** (below), through the tunnel or through DNS you manage.
- **Databases from outside:** Postgres can have a TLS-only **TCP proxy**, open only to the addresses you allow.
- **Just for you and your team:** **Open** on a private service (below).

Inside the service, `TRAMLINE_PUBLIC_DOMAIN` is the address the public uses: its first verified custom domain if it has one, else its generated domain. Publishing a domain shows as a change on the changes bar; deploy it and the service's containers get the new address.

### Open a private service

A service with a port but no public domain (Supabase's Studio, an admin panel, a queue's dashboard) has an **Open** button at the top of its panel. It opens the service in a new tab, at an address of its own, for the person who clicked and nobody else:

- **The address** is made the first time anyone opens the service: `<service>-<id>.<your tunnel's domain>` through the Cloudflare tunnel when there is one (Tramline makes the DNS record), else under the base domain, through the edge nodes.
- **Who gets in:** each click gives that person a key of their own, good for 12 hours. It travels after the `#` in the address, which browsers never send anywhere, and becomes a cookie for that address alone. The edge lets in only requests carrying a key; anything else gets a page saying the service is private, and never reaches it.
- **Who can open it:** anyone in the organization. Someone who leaves it loses their keys within half a minute.

Opening needs an agent that keeps the address private (the one running the tunnel's connector, or an edge node); Tramline says which to update if one is too old, and never gives the address to an older agent, which would serve it to anyone.

### Publish a domain of your own

With a **Public Access Tunnel** set up on **Nodes**, and its connector running on a node:

1. Open the service, then **Settings → Networking**, and make sure it has a **port**.
2. Under **Custom domains**, leave **Through the tunnel** selected, enter a name under your domain (e.g. `api.example.com`), and click **Publish**.

Tramline creates the DNS record and the tunnel route itself, and it's live at `https://api.example.com` within a minute. There are no ports to open, and Cloudflare provides the certificate. Only services you publish are reachable; databases and everything else stay private. Removing the domain unpublishes it again.

Without a tunnel, choose **DNS I manage**: point a CNAME at Tramline's edge nodes and add the TXT record it shows, to prove the domain is yours.

## Roadmap

Tramline is being built in phases. The [full roadmap](docs/roadmap.md) has the details.

- [x] **Foundations**: accounts, organizations, projects
- [x] **Canvas and configuration**: services, variables, environments, staged changes
- [x] **Local deploys**: agent, ingress, live logs, zero-downtime swaps, hardened defaults
- [x] **Builds from source**: rootless BuildKit, Railpack, GitHub App, image scanning
- [x] **Data and networking**: volumes, encrypted backups, custom domains, cron, data browser
- [x] **Agent access**: API tokens, audit log, MCP server, GitHub OIDC, 2FA and passkeys
- [ ] **Multiple machines**: enroll nodes, schedule and drain across them, a WireGuard mesh with edge nodes ✅; next, an adapter SDK and Proxmox
- [ ] **Cloud providers and GPUs**: Hetzner, AWS, GCP and Azure, GPU nodes from neoclouds like Lambda, plus node pools
- [ ] **Templates**: one-click stacks from a gallery, starting with Supabase, mailcow and an AI sandbox
- [ ] **Price engine**: compare providers and place each workload where it's cheapest
- [ ] **Storage**: S3-compatible buckets on the canvas with a key per service, self-hosted on Garage ✅, on AWS ✅, on Google Cloud ✅, on DigitalOcean ✅, on Linode ✅, on Lightsail (one key shared per bucket) ✅, on Hetzner (one key shared per account) ✅
- [ ] **Production ready**: PR preview environments ✅; next, a `tram` CLI and a one-line installer

## Contributing

Tramline is built in the open, and it's early enough that your work will shape what it becomes. Whether it's fixing a typo, filing a bug, polishing the UI or writing the Proxmox adapter, contributions of every size are welcome.

- 🐛 **Found a bug or have an idea?** [Open an issue](https://github.com/JTCorrin/tramline/issues).
- 🛠️ **Want to write code?** [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, architecture and tests.
- 🗺️ **Looking for something big?** Phase 6 (multi-node and compute adapters) is up next on the [roadmap](docs/roadmap.md).
- 🔐 **Found a vulnerability?** Please report it privately. See [SECURITY.md](SECURITY.md).

If Tramline looks useful to you, a ⭐ helps other people find it.

## License

Tramline is free software under the [GNU Affero General Public License v3.0](LICENSE). You can use, modify and self-host it freely. If you offer a modified version as a service, you share your changes too.

<div align="center">
<br>
<sub>Built with SvelteKit, Svelte Flow, Docker, BuildKit, Railpack, Caddy and Trivy.</sub>
</div>
