# Tramline roadmap

## Context

Tramline is an open-source, self-hosted, slimmed-down Railway. It keeps Railway's UX: **Project → empty canvas → right-click to add components → side panel for deployments, variables, networking and settings**. Workloads run on compute the user chooses (local Docker, Proxmox, Hetzner/AWS/GCP/Azure), and Tramline can recommend the cheapest place to run them.

Core decisions:

- **Self-hosted first**: one install per team, SQLite is the control-plane database.
- **Compute model**: Tramline provisions or enrolls Linux VMs, runs a **Tramline agent + Docker** on each, and schedules containers onto them. Every provider uses the same runtime, so prices can be compared like for like.
- **Agent in TypeScript**, shipped as a single binary with `bun build --compile`.
- **First deploy target: local Docker.**

---

## Architecture

```
 Browser (SvelteKit UI)       tram CLI · MCP server (agents)
   │  resource layer (get/getAll/update…)   │
   └──────────── packages/client ───────────┘
                     │ HTTPS  /api/v1  + SSE /api/v1/events
┌────────────────────▼───────────────────────────────────────┐
│ Control plane — apps/web (SvelteKit, adapter-node, 1 proc) │
│  • REST API (zod-validated, versioned)                     │
│  • Domain services (src/lib/server/domain/*)               │
│  • SQLite + Drizzle (WAL)   • better-auth (+organization)  │
│  • Job queue (SQLite-backed) • Reconciler / scheduler      │
│  • Agent gateway (WebSocket)  • Pricing catalog + placement│
│  • Adapter registry (manual, proxmox, hetzner, aws, gcp…) │
└───────────▲───────────────────────────────▲────────────────┘
            │ agent dials OUT over wss       │ cloud APIs
   ┌────────┴────────┐  WireGuard mesh  ┌────┴────────────┐
   │ Node (local)    │◄───────────────►│ Node (cloud VM)  │
   │ tramline-agent  │                  │ tramline-agent   │
   │ Docker, Caddy,  │                  │ Docker, Caddy,   │
   │ BuildKit, DNS   │                  │ DNS              │
   └─────────────────┘                  └──────────────────┘
```

Core principles:

1. **Desired state vs actual state.** The UI and API only change _desired state_ in the DB. The **reconciler** works out placement and sends each node its full desired state. The **agent** converges locally (pull images, start/stop containers, configure Caddy) and reports actual state back. This is the kubelet pattern: it survives disconnects, retries are idempotent, and there is one code path.
2. **Local Docker goes through the agent too.** The "local" node is just an agent on the same host, started alongside `pnpm dev`. Moving to multiple nodes in Phase 6 is then an install step, not a rewrite.
3. **Agents dial out** to the control plane. This works behind NAT and on home Proxmox, and nodes never need an inbound control port.
4. **One public API.** The UI, CLI and future Terraform provider all use `/api/v1`. That is why the resource layer sits on REST and not on SvelteKit remote functions.

### Repo layout (pnpm monorepo; the current scaffold moves into `apps/web`)

```
apps/web/            SvelteKit UI + /api/v1 + control-plane workers
  src/lib/server/db/           drizzle schema, migrations, client
  src/lib/server/domain/       projects, services, deployments, variables… (business logic)
  src/lib/server/reconciler/   scheduler + desired-state builder
  src/lib/server/queue/        SQLite job queue
  src/lib/server/agents/       WebSocket gateway, node registry
  src/lib/server/adapters/     adapter registry, account mgmt, node pool orchestration
  src/lib/server/pricing/      offer aggregation (from adapters) + placement
  src/lib/resources/           Svelte reactive resource layer (*.svelte.ts)
  src/lib/components/ui/       shadcn-svelte
  src/lib/components/canvas/   Svelte Flow nodes/edges/context menu
apps/agent/          node agent (Bun → single binary): docker, caddy, wireguard, dns
packages/contracts/  zod schemas: API DTOs + agent protocol messages (shared types)
packages/client/     typed apiClient + resource definitions (used by web + CLI)
packages/adapter-sdk/        ComputeAdapter interface, helpers, conformance test suite, fake adapter
packages/adapters/manual/    "any Linux box" (join script) — built in
packages/adapters/proxmox/   first real adapter
packages/adapters/hetzner|aws|gcp|azure/   later, same contract
```

### Resource model

Three layers, with one source of truth for types (`packages/contracts`):

```ts
// packages/client/src/resource.ts
export const defineResource =
	<T, C, U, Q = void>(path: string) =>
	(http: Http) => ({
		getAll: (query?: Q) => http.get<T[]>(path, query),
		get: (id: string) => http.get<T>(`${path}/${id}`),
		create: (input: C) => http.post<T>(path, input),
		update: (id: string, patch: U) => http.patch<T>(`${path}/${id}`, patch),
		remove: (id: string) => http.delete<void>(`${path}/${id}`)
	});

// packages/client/src/index.ts
export const createClient = (opts: { baseUrl: string; fetch?: typeof fetch; token?: string }) => {
	const http = createHttp(opts);
	return {
		projects: projects(http),
		services: { ...services(http), deploy: (id: string) => http.post(`/services/${id}/deploy`) },
		deployments: {
			...deployments(http),
			rollback: (id: string) => http.post(`/deployments/${id}/rollback`)
		},
		variables: variables(http) /* … */
	};
};
```

- **Svelte layer** (`apps/web/src/lib/resources/*.svelte.ts`): rune-based cached stores, e.g. `const svc = service(id)` returns `{ data, loading, error, update(patch) }`. They do optimistic updates and are invalidated by SSE events, so the canvas and panels update live during deploys.
- **SSR**: `+page.ts` loads call the same client with `event.fetch`.
- **Server**: `routes/api/v1/services/[id]/+server.ts` runs `Contract.parse(body)`, calls `domain.services.update(ctx, id, patch)` and returns the DTO. Route files stay thin; domain functions hold the authorization and logic.
- IDs use prefixed ULIDs (`prj_…`, `svc_…`, `dep_…`) so they are readable in logs and URLs.

### Compute adapters (Proxmox first)

Each place compute can come from is an **adapter**: a self-contained package that implements one contract. The control plane only talks to the contract, so the scheduler, pricing and UI never contain any provider-specific code.

```ts
// packages/adapter-sdk/src/index.ts
export interface ComputeAdapter<Creds = unknown> {
	meta: { id: 'proxmox' | 'hetzner' | string; name: string; icon: string };
	credentials: z.ZodType<Creds>; // drives the auto-generated "Connect account" form
	capabilities: { spot: boolean; arch: ('amd64' | 'arm64')[]; autoProvision: boolean };
	validate(creds: Creds): Promise<void>; // "Test connection" button
	listRegions(creds: Creds): Promise<Region[]>; // Proxmox: cluster nodes / zones
	listOffers(creds: Creds, region: string): Promise<Offer[]>; // sizes + $/hr → feeds pricing
	createNode(creds: Creds, spec: NodeSpec): Promise<ProviderNode>; // spec carries cloud-init + join token
	getNode(creds: Creds, id: string): Promise<ProviderNode | null>;
	listNodes(creds: Creds): Promise<ProviderNode[]>; // orphan/drift detection
	destroyNode(creds: Creds, id: string): Promise<void>;
}
```

- **The adapter only provisions a VM.** Everything after boot (Docker, agent, WireGuard, workloads) is identical everywhere because the agent enrolls itself. That keeps adapters small: Proxmox is roughly "clone cloud-init template → set cores/mem/disk → start".
- **`manual` is the built-in baseline adapter.** `createNode` returns an install command instead of calling an API, and the local Docker node is a `manual` node on localhost.
- **Pricing comes from adapters** (`listOffers`), so a new adapter automatically appears in cost comparisons. Proxmox offers are priced from a user-entered $/month for the host (or $0).
- **The conformance suite** in `adapter-sdk` (create → wait for enrollment → destroy → no orphans) runs against every adapter, and a `fake` adapter backs the unit tests. Community adapters (DigitalOcean, Vultr, OVH, Linode…) only need to pass it.
- The same pattern applies later to other integrations: **git** (GitHub first, then GitLab/Gitea), **DNS** (Cloudflare for automatic records) and **backup storage** (S3-compatible).

### Data model (Drizzle, SQLite)

- **Auth/tenancy**: better-auth tables + `organization` plugin (teams, members, roles) + API tokens.
- `project` (orgId, name) → `environment` (projectId, name; `production` created by default).
- `service` (projectId, name, icon, kind: `image|repo|database|empty`, canvas x/y).
- `service_instance`: per-environment config (source, build, deploy: start cmd, replicas, healthcheck, restart policy, cpu/mem limits, cron schedule; networking; placement pin). This matches Railway, where every service has config per environment.
- `variable` (scope: environment-shared or service_instance; key; **AES-256-GCM encrypted value**; sealed flag).
- `staged_change` (environmentId, target, JSON patch, author). Edits are staged, and "Deploy N changes" applies them, as in Railway.
- `deployment` (instanceId, status `queued|building|deploying|active|failed|crashed|removed`, immutable config + resolved-vars snapshot, imageRef, commit).
- `volume`, `domain` (generated|custom, port, cert status), `node` (adapterId, adapter account, region, capacity, status, wg key/IP, lastSeen), `adapter_account` (adapterId, encrypted credentials), `node_pool`, `price_offer`, `job`, `audit_log`, `git_installation`.

---

## Beyond the original brief

- **Staged changes + Deploy button**: a core part of Railway's UX, and a safety net.
- **Environments** (prod/staging, duplicate env) and **PR preview environments**.
- **Reference variables** `${{Postgres.DATABASE_URL}}`, `${{shared.KEY}}`, plus Tramline-provided vars (`PORT`, `TRAMLINE_PRIVATE_DOMAIN`, `TRAMLINE_PUBLIC_DOMAIN`…). **Canvas edges are drawn from these references**, which is how Railway shows its connection lines.
- **Secrets encrypted at rest** (master key from `TRAMLINE_SECRET_KEY`) for env vars and cloud credentials.
- **Zero-downtime deploys** (start new → healthcheck → swap ingress → stop old), **rollback**, restart policies, replicas, **cron services**.
- **Builds via Railpack** (Railway's own open-source BuildKit builder) with Dockerfile auto-detection, plus an internal registry.
- **Control-plane backups**: SQLite is the brain, so add **Litestream** to S3-compatible storage.
- **Hetzner as the first public cloud.** It has the simplest API and the cheapest VMs, which makes it a good test of the provider abstraction before AWS, GCP and Azure.
- **"Bring any Linux box" node enrollment** (`curl … | sh` with a join token). This covers Proxmox VMs, VPSes and Raspberry Pis before any cloud API work.
- **Pricing caveats built into placement**: cross-cloud egress and latency are real costs. An environment defaults to one placement group (provider + region). Services with volumes are sticky. Spot instances are opt-in and only for stateless services.
- Audit log, RBAC, API tokens, deploy notifications (webhook/Discord/Slack), `tram` CLI, config-as-code (`tramline.json`), project templates, an install script/compose file for Tramline itself, CI, and a license choice (see the end).
- Swap `adapter-auto` for **`adapter-node`**: we need a long-lived process for the reconciler, queue, SSE and agent WebSockets.

---

## Secure by default

Security is a core reason for Tramline to exist, so every default should be the safe one, and anything less safe should be an explicit, visible opt-out. The checklist people apply by hand to a fresh VPS (key-only SSH, a non-root user, a closed firewall, fail2ban, everything in a repo behind Caddy, off-server backups) should simply be **what Tramline does** to every node it creates or enrolls.

**Already in place**

- Variable values and deployment snapshots are encrypted at rest (AES-256-GCM, key derived from `TRAMLINE_SECRET_KEY`), masked in the UI, and sent only to the node that runs the deployment.
- Agents dial out with per-node bearer tokens (stored hashed), so nodes need no inbound control port. An agent can only write logs for its own deployments.
- One isolated network per environment. Caddy's admin API is never exposed. Sign-in is rate limited, and org data is scoped in every query (with tests that check it).

**Nodes (VMs and Proxmox guests)**: a hardening baseline applied by cloud-init or the `manual` install script, reported back by the agent:

- **SSH:** key-only, no root login, no passwords. Tramline itself never needs SSH (the agent dials out), so by default port 22 is closed or limited to an admin IP, with an emergency "open SSH for 1 hour" switch in the UI.
- **Non-root:** a dedicated `tramline` system user runs the agent. Rootless Docker or `userns-remap` is offered where supported, because membership of the `docker` group is effectively root.
- **Firewall:** nftables default-deny inbound. Only 80/443 are open on ingress nodes, plus the WireGuard UDP port between nodes. Adapters also configure the provider firewall or security group (two layers).
- **Brute force:** fail2ban or sshguard whenever SSH is open. Unattended security upgrades, time sync, and minimal base images (Ubuntu LTS or Debian, Flatcar later).
- **Posture view:** each node shows a checklist (SSH, firewall, updates, Docker mode, disk encryption) with a score, and the control plane warns when a node drifts.

**Workloads**

- **Container defaults:** `no-new-privileges`, all capabilities dropped except a small allowlist, PID and memory limits, `/var/run/docker.sock` never mountable into user containers, and an optional read-only root filesystem.
- **Images:** tags resolved to a digest at deploy time and pinned in the snapshot, so a rollback really is the same image. A vulnerability scan (Trivy) runs before every new image runs, with warnings or optional blocking ✅ (Phase 3.5). SBOMs are stored (later).
- **Secrets:**
  - "Sealed" variables (write-only, never shown again after saving).
  - Known secret values redacted from deployment logs.
  - Envelope encryption: a key per environment, wrapped by the master key, so the master key can be rotated without redeploying.
  - Secrets optionally mounted as tmpfs files instead of env vars.
  - Build secrets passed as BuildKit secret mounts, never as `ARG`.
  - External secret stores later (1Password, Vault, AWS or GCP Secrets Manager).

**Control plane and account security**

- 2FA and passkeys (better-auth plugins), scoped and expiring API tokens, an audit log (including who revealed a secret), and RBAC.
- Security headers and CSP on by default; HSTS on generated domains.
- Agent ↔ control plane over TLS. mTLS and token rotation arrive with remote nodes.
- Signed agent binaries and a checksum-verified install script.

**Recoverability (the "no backup is a gamble" rule)**

- Litestream streams the control-plane SQLite database to S3-compatible storage.
- Scheduled database and volume backups go **off the node**, with restore drills run in CI.
- Config-as-code and project export, so an install can be rebuilt from a repo plus a backup.

**CI supply chain:** CodeQL, `pnpm audit`, gitleaks secret scanning, Dependabot or Renovate, and pinned GitHub Actions.

**No long-lived credentials: Tramline as an OIDC identity provider**

The best secret is one that doesn't exist. Rather than pasting AWS, GCP or Azure keys into variables, a deployment proves _who it is_, and the cloud hands it short-lived credentials. GitHub Actions and Vercel already do this, and Tramline is well placed to do it too, because it already knows exactly which org, project, environment, service and deployment every container belongs to.

- **Issuer:** each install is an OIDC issuer. It serves `/.well-known/openid-configuration` and a JWKS with rotating signing keys, held encrypted like other secrets.
- **Per-deployment tokens:** the agent mounts a signed JWT into each container as a tmpfs file and refreshes it before it expires (around 1 hour, never stored at rest). It works like a Kubernetes projected service-account token.
  - Claims: `sub=org:acme:project:shop:environment:production:service:api`, plus the deployment ID, node and audience.
  - The audience is configurable per service: `sts.amazonaws.com`, a GCP pool, or `api://AzureADTokenExchange`.
- **No SDK changes:** Tramline sets the standard environment variables the official cloud SDKs already read:
  - **AWS:** `AWS_ROLE_ARN` + `AWS_WEB_IDENTITY_TOKEN_FILE`
  - **GCP:** a generated external-account `GOOGLE_APPLICATION_CREDENTIALS` file
  - **Azure:** `AZURE_FEDERATED_TOKEN_FILE` + client and tenant IDs
  - **HashiCorp Vault:** JWT auth

  You configure a trust policy once in the cloud, matching on `sub` (for example "only production of `shop/api`"), and then there are no keys to paste, rotate or leak.

- **The canvas:** a service gets a "Cloud identity" setting with a role per provider and a copyable trust-policy snippet. Tramline can't recover a deployment's credentials afterwards, because the cloud mints them per request.
- **Constraint (self-hosting):** the cloud must be able to fetch the issuer's discovery document over public HTTPS. Installs on a private network (behind Proxmox or a LAN) can publish just the discovery document and JWKS to a public bucket or static site. Tramline automates that upload, and only public keys leave the network.
- **The other direction:**
  - CI deploys to Tramline using **GitHub Actions' OIDC token** under a trust policy (repo, branch, environment), so CI holds no Tramline API token.
  - Agents on cloud nodes can authenticate with the cloud's instance identity instead of a static join token.
  - Compute adapters use workload-identity federation for provider APIs wherever Tramline itself runs in that cloud.
- **What remains secret:** services that only accept static keys (many SaaS APIs) still need them. Those stay sealed, redacted and envelope-encrypted, and an optional external store (1Password, Vault) fetches them at deploy time so they never sit in Tramline at all. Credentials Tramline generates itself (for example database passwords) never need to be seen by a person.

**Where it lands**

- **Phase 2.5 ✅:**
  - Container defaults: `no-new-privileges`, capabilities trimmed to an allowlist (no `NET_RAW` or `MKNOD`), a PID limit, optional memory limit and read-only root, no host mounts. The ingress keeps only `NET_BIND_SERVICE`.
  - Sealed variables: write-only, can be replaced or restored but never revealed, and not visible in the raw editor or the API.
  - Log redaction of sealed and secret-looking values and URL passwords.
  - Nonce-based CSP plus `nosniff`, `X-Frame-Options`, a referrer policy, a permissions policy, and HSTS over HTTPS. HSTS is also set on HTTPS ingress routes, and every e2e test fails on a CSP violation.
  - CI security: CodeQL (security-extended), gitleaks, `pnpm audit` (high and above), Dependabot, and least-privilege workflow permissions.
  - `SECURITY.md`.
  - Found and fixed while verifying on a real Docker host:
    - Agents only ever touch containers labelled with their own node ID, and each node has its own ingress, so a misconfigured or second agent can't remove another install's services.
    - Old containers drain for 10s after the route moves. A swap was measured at 334 out of 334 requests answered with 200.
    - Routes are dropped when the last deployment goes.
    - The deploy timeout counts from scheduling, not from queueing.
    - A rejected agent token now backs off and re-reads the token file instead of stopping the agent.
    - Deploy waits for in-flight edits, and forms can't submit before the page has hydrated.
- **Phase 3 ✅:** BuildKit secret mounts, image digest pinning, a rootless builder, and pinned and verified build tools.
  - GitHub: a private, read-only app (`contents` and `metadata` only) whose private key and webhook secret are encrypted at rest. Installation tokens last an hour, are cached in memory only and are handed to the builder through git's environment, never in a URL.
  - Webhooks are HMAC-verified in constant time; the manifest, install and setup redirects are bound to a state cookie; installations are verified with GitHub before they're connected and never shared across organizations.
- **Phase 3.5 ✅:** image vulnerability scanning with Trivy, warning by default or blocking fixable critical findings, on built and registry images alike.
- **Phase 4:** off-site backups and Litestream (moved forward from Phase 9), plus restore drills.
- **Phase 5 ✅:** token scopes and the audit log (5a); 2FA, passkeys and **GitHub Actions OIDC for deploying to Tramline** with no CI secrets (5b).
- **Phase 5.5 (workload identity):** Tramline as an OIDC issuer (discovery, JWKS and key rotation), per-deployment tokens mounted and refreshed by the agent, AWS, GCP, Azure and Vault federation with trust-policy snippets on the canvas, and publishing the JWKS for private installs. Tested end to end against real AWS STS in a scheduled CI job.
- **Phase 6:** node hardening baseline, `tramline` user, firewall, fail2ban, WireGuard-only node traffic, mTLS agents, posture view, and the database TCP proxy (opt-in, TLS enforced by the database, IP allowlist in the host firewall).
- **Phase 7:** provider firewalls and security groups, no public SSH by default on cloud nodes.

## Phases

Each phase ends with a demoable result. Phases 0–2 are the MVP spine.

### Phase 0: Foundations ✅

- `git init`, move the scaffold into `apps/web`, set up the pnpm workspace with `packages/contracts` and `packages/client`, and add CI (lint, check, test).
- Install: `drizzle-orm`, `drizzle-kit`, `better-sqlite3`, `better-auth`, `zod`, `ulid`, `@sveltejs/adapter-node`, `shadcn-svelte` (bits-ui, tailwind-variants, tailwind-merge, `@lucide/svelte`), `mode-watcher` (dark-first, Railway style), `svelte-sonner`, `@xyflow/svelte` (**Svelte Flow**, the library you were thinking of).
- Drizzle setup (WAL, migrations), better-auth with email/password + GitHub OAuth + organization plugin, and auth guard in `hooks.server.ts`.
- `createHttp`, `defineResource`, the API error envelope and auth context, plus the first resource (`projects`) end to end as the reference pattern.
- App shell: sign-in, org switcher, projects dashboard, theme.
- **Exit:** sign up → create org → create/list/rename/delete projects through the resource layer, with unit tests for the client and domain.

### Phase 1: Canvas and configuration (no infrastructure yet) ✅

- Project page = full-screen Svelte Flow canvas: pan/zoom, minimap, dot grid, positions saved (debounced `services.update`).
- **Right-click context menu** + `⌘K` palette: _GitHub Repo · Docker Image · Database (Postgres/MySQL/Redis/Mongo) · Empty Service_. Custom service node: icon, name, status pill, domain, volume badge.
- **Service side panel** (Sheet) with tabs: **Deployments · Variables · Metrics · Settings** (Source, Build, Deploy, Networking, Volumes, Danger zone).
- Variables editor: table + raw `.env` mode, shared variables, reference autocomplete, edges drawn from references, cycle detection.
- Environment switcher; **staged changes** banner with diff view and "Deploy".
- SSE event bus `/api/v1/events?projectId=` wired into resource-cache invalidation.
- **Exit:** the whole Railway experience works in "design mode". Deploy creates a `queued` deployment record. Playwright covers right-click → add → configure → stage → deploy.

### Phase 2: Agent and local Docker deploys (image services) ✅ (real-Docker e2e runs in CI)

- **Agent protocol** (`packages/contracts/src/agent.ts`): `hello`, the node's full desired state, an actual-state report, and log batches.
  - **Transport:** HTTPS with long-polling rather than WebSockets. The agent still dials out (so NAT is fine), it works through any proxy, and every exchange is idempotent. WebSockets can come later for interactive `exec`.
- **`apps/agent`:**
  - Uses dockerode, behind a `ContainerRuntime` interface so it can be tested with a fake.
  - Runs three loops: a sync loop (long-poll, then converge), a report loop (observe, health-check, report, and re-converge periodically to repair drift), and a log shipper.
  - Detects Docker outages and reports them.
- **Ingress:** a `tramline-ingress` Caddy container. The agent pushes its routes into the container and loads them with `caddy reload`, so Caddy's admin API never leaves the container and no host files are shared with it. (It first used a bind-mounted file with `--watch`; Caddy could read a half-written file and some file-sharing layers served it a stale copy, so new routes intermittently never went live.) It joins every environment network, which lets it run healthchecks too.
- **Control plane:**
  - Registry for the built-in `local` node; its token is written to `data/local-agent.token`.
  - A deterministic desired-state builder with a revision hash.
  - A **reconciler** state machine (queued → deploying → active ⇄ crashed, or → failed), with stability and healthcheck gates, startup crash-loop detection and a 10-minute timeout.
  - Zero-downtime swaps: public routes point at a per-deployment alias, and the old deployment is removed only once the new one is live.
  - Redeploy, rollback and remove.
- **Networking v1:**
  - One Docker network per environment, with `<service>.<env>.tramline.internal` aliases.
  - A stable generated domain `<svc>-<hex>.<baseDomain>`, also exposed as `TRAMLINE_PUBLIC_DOMAIN`. `localhost` serves plain HTTP; real domains get automatic HTTPS.
- **UI:** deployments tab with live status messages, SSE-streamed logs, redeploy/rollback/remove buttons, the URL on the node and in the panel, and a node status indicator.
- **Deferred:** the SQLite job queue moves to Phase 3, where builds need it. Cron services move to Phase 4.
- **Exit:** `e2e/deploy.e2e.ts` (run with `TRAMLINE_E2E_DOCKER=1`): deploy `traefik/whoami` with a healthcheck, reach it through the ingress, see its logs, remove it, and get a 404.

### Phase 3: Builds from source

**3a: build pipeline ✅** (verified end to end on Docker, e2e in CI)

- **Builder:** one **rootless BuildKit** container per node (`tramline-builder-<node>`), never `--privileged`. It runs as uid 1000 with a persistent cache volume.
  - The trade-off: its user namespace needs Docker's seccomp and AppArmor profiles relaxed, and it keeps Docker's default capabilities.
  - It is separate from workloads, which keep the hardened defaults.
- **Pipeline:** shallow clone of a branch or exact commit → **Railpack** (`prepare` + its BuildKit frontend), or a Dockerfile when one is present or chosen → image streamed straight into the node's Docker → deploy.
  - The root directory can't escape the repository.
  - Build output streams live into the deployment log as its own stream, with secrets redacted.
- **Supply chain:** the Railpack CLI is downloaded from the official release and checked against a pinned sha256. The Railpack frontend and BuildKit images are pinned by digest (`apps/agent/src/pins.ts`).
- **Build secrets:** every service variable is a **BuildKit secret**, passed only in the build process's environment. Verified with a canary on a real build: absent from the image's environment, its layer history, its raw bytes and the build log, yet available at runtime.
- **Reconciler:** `queued → building → deploying`, with a 30-minute build timeout. The image ID and commit are recorded, and the commit shows in the UI.
  - **Redeploy and rollback reuse the built image** (no clone, no rebuild).
  - Image deployments **pin the digest they first pulled**, so a rollback runs exactly that image.
- **Housekeeping:** the newest 3 built images per service are kept and older ones removed.
- **Builds sized to their node ✅** (unit-tested; not yet watched on a real out-of-memory build): a fixed 4 GB build next to running services took down a small cloud machine. Now:
  - **The memory a build gets** is what the node has left for work (less a tenth, or at least 256 MB, for the system) once services' memory requests or limits are taken out, between 512 MB and 4 GB. The agent also keeps it within the memory free when the build starts, as services with no limit reserve nothing but still use memory. A build over its limit is killed by itself, not the node.
  - **The scheduler holds a building node's build memory**, so work that reserves memory goes elsewhere or waits, and a second build waits for the first ("Waiting for the build on … to finish"). A build is placed only where at least 1 GB is left (all of a smaller machine's room): "Waiting for a node with 1024 MB of memory free to build this service".
  - **A build that ran out of memory says so**, from its output (`exit code: 137`, `Killed`, a JavaScript heap error) or Docker's out-of-memory flag, and suggests a node with more memory free or a build that uses less, in place of "The build failed".
- **Deferred:** the internal registry, since images load directly into the node's Docker until there are several nodes; it arrived in 7e. The job queue turned out to be unnecessary: builds are driven by desired state like everything else.
- **Found while verifying on real Docker:**
  - dockerode's `followProgress` ignores `{"error": …}` lines, so failed pulls and loads looked successful. These now fail properly.
  - Ending the image stream early truncated large images under backpressure.

**3b: GitHub ✅** (verified against the real GitHub API; signed-push e2e in CI)

- **GitHub App in one click** via GitHub's manifest flow, from **Settings → GitHub**, on a personal account or a GitHub organization. Only owners and admins can connect it.
  - Read-only `contents` and `metadata` permissions. Push webhooks are requested only when `TRAMLINE_URL` is https and reachable from the internet.
  - Credentials are encrypted at rest. Installations are checked with GitHub before they're connected to an organization.
- **Repo picker** in the source dialog, listing every repository the organization's installations can read; picking one fills in the URL and default branch.
- **Private repos** clone with 1-hour installation tokens, attached to each build when the agent fetches its desired state and never stored. Services added by URL before the app was connected use the organization's installation on the repository's owner.
- **Auto-deploy:** a "Deploy on push" switch per service (on by default).
  - **Webhooks:** signed `push` events deploy the pushed commit to every matching service and branch, skipping deletions, tags and commits already deployed. With a root directory set, only pushes that touch it deploy.
  - **Polling** when GitHub can't reach the install: every `TRAMLINE_GIT_POLL_SECONDS` (5× slower when webhooks work, as a safety net), using ETags so unchanged branches cost nothing. Public repositories without the app are checked every 5 minutes to stay inside GitHub's anonymous rate limit.
  - Auto-deploys use the applied configuration and variables; staged edits stay staged.
- The deployment log follows the newest deployment, so a push's build log appears without a click.
- **Deferred:** watch paths beyond the root directory move to Phase 4 alongside config-as-code.
- **Exit:** `e2e/github.e2e.ts`: create the app through the manifest flow (GitHub stubbed), then a signed push webhook deploys the pushed commit.

### Phase 3.5: Image vulnerability scanning ✅ (verified on Docker; e2e in CI)

- **Trivy in the builder:** the pinned Trivy CLI (checksum-verified, like Railpack) runs inside each node's rootless builder, never with the Docker socket. Its vulnerability database is cached on the builder's volume.
- **Before anything runs:**
  - **Built images** are written to a tarball, scanned, and only then loaded into Docker, so a refused image never reaches it.
  - **Registry images** get a short "Scanning image" stage: the agent pulls the image, Trivy scans that exact digest from the registry, and the deployment runs by that digest (which also pins it for rollbacks).
  - **Redeploys and rollbacks** of an image that already ran reuse it and its scan.
- **Policy per service** (Settings → Security → Vulnerability scan):
  - `warn` (the default): findings are shown and the image deploys.
  - `block`: images with **critical vulnerabilities that have a fix** are refused, and so are images that could not be scanned. Unfixable criticals are shown but don't block, since there is nothing to upgrade to.
  - `off`: no scan.
- **Results:** counts per severity and the 50 most severe findings are stored on the deployment, shown as a summary line and a findings table with links to each advisory, and the full scan output is in the build log.
- **Exit:** `e2e/scan.e2e.ts`: block mode refuses `alpine:3.12.0` (fixable critical vulnerabilities) before it runs; `e2e/deploy.e2e.ts` and `e2e/build.e2e.ts` scan in warn mode and deploy.
- **Deferred:**
  - SBOMs.
  - Rescanning running deployments when new vulnerabilities are published.
  - Private registry credentials, which image services don't support yet.
  - The first scan on a node downloads Trivy's vulnerability database (about 1.5 minutes on the connection it was tested on), and Trivy refreshes it daily, so some scans take longer.

### Phase 4: Data, variables and networking depth

Database templates with generated credentials and connection variables, `${{Service.KEY}}` references with canvas edges, and resolution snapshotted at deploy time already landed in Phase 1. Phase 4 is split in three.

**4a: volumes ✅** (verified on Docker; e2e in CI)

- **One volume per service and environment**, set as a mount path in Settings → Volume (Railway's model). It is a named Docker volume created by the agent and labelled with its node. The path is exposed to the service as `TRAMLINE_VOLUME_MOUNT_PATH`.
- **Database templates come with one:** Postgres (`/var/lib/postgresql/data`), MySQL (`/var/lib/mysql`), Redis (`/data`, now append-only) and MongoDB (`/data/db`).
- **Recreate, not swap:** two containers must never share a data directory. For a service with a volume:
  - The old deployment stops first ("Stopping for dep_…"), and the new one waits until the agent reports the old container gone.
  - That means a few seconds of downtime per deploy, as on Railway. If the new deployment fails, the old one runs again.
  - Such a service runs a single replica.
- **Clean shutdown:** workloads are stopped with SIGTERM before removal, with 30s for services with a volume (10s otherwise), so databases flush to disk.
- **Sticky placement:** the volume is pinned to the node the service first ran on, and later deployments wait for that node.
- **Lifecycle:** detaching a volume (clearing the mount path) keeps its data for later. Deleting the service or environment deletes the volume: the agent removes it once no container uses it, and the control plane forgets it when the node stops reporting it.
- **Exit:** `e2e/data.e2e.ts`: PostgREST connects to Postgres through `${{Postgres.DATABASE_URL}}` over the private network; Postgres is redeployed, finds its existing data ("Skipping initialization"), and PostgREST reconnects.
- **Deferred:** volume size limits and usage (Docker's local volumes don't enforce a size); volumes for non-root images whose mount path doesn't exist in the image (Docker creates it owned by root).

**4b: backups ✅** (verified on Docker against an S3 gateway; e2e in CI)

- **Storage per organization:** any S3-compatible bucket, set in Settings → Backups by owners and admins, with a "Test connection" that writes and deletes an object. The secret key is encrypted at rest and never returned.
- **Credentials stay on the control plane:** for each job it signs a short-lived URL (AWS SigV4 presigning, checked against AWS's published example and against a real S3 server) that allows exactly one upload or download. Nodes never hold bucket credentials.
- **What a backup contains:**
  - Postgres, MySQL and MongoDB templates: a consistent native dump (`pg_dumpall`, `mysqldump --single-transaction`, `mongodump`), taken inside the running database container with credentials from its own environment, with no downtime.
  - Any other volume (including Redis, whose append-only files are the reliable copy): a `tar` archive made by a locked-down helper container (pinned busybox, no network, the volume mounted read-only, one capability). It is crash-consistent: taken while the service runs.
- **Encryption on the node:** every backup is gzip-compressed and encrypted with AES-256-GCM using a random per-backup key. The key is stored wrapped with the install's secret key, so the bucket provider never sees plaintext; restoring needs this install or its `TRAMLINE_SECRET_KEY`.
- **Restore:**
  - From the service's Backups tab, after a confirmation.
  - The backup must decrypt and authenticate completely before anything is applied.
  - Native dumps load into the running database. Postgres drops databases `WITH (FORCE)`, so connected apps can't make the restore load on top of the old data.
  - Volume archives replace the volume while the service's containers are held stopped, and the containers start again afterwards.
- **Schedules:** daily or weekly per volume, applied at once (no deploy), keeping the newest N scheduled backups and deleting older objects from the bucket. Jobs that don't finish within 6 hours are failed.
- **Exit:** `e2e/backups.e2e.ts`:
  - Postgres: a row is written, backed up, changed and restored; only the original row is back, and the object in the bucket is encrypted.
  - A plain Redis volume: the same round trip while the service is stopped and started again.
- **Restore drills:** proof that a backup can be restored, without touching the service. A drill runs weekly against each scheduled volume's newest backup, or on demand with "Verify".
  - Every backup must decrypt, authenticate and decompress completely.
  - Postgres dumps are loaded into a throwaway Postgres of the same image (no network), and the databases and tables that arrive are counted.
  - MySQL and MongoDB dumps are checked for their format.
  - Volume archives are read back to the end.
  - The result shows on the backup, e.g. "Verified 2 days ago: Loaded 1 database with 3 tables".
- **The control plane's own database:** `TRAMLINE_BACKUP_S3_*` points it at an install-wide bucket.
  - **Snapshots:** every `TRAMLINE_BACKUP_INTERVAL_MINUTES` (default 60) the database is snapshotted with `VACUUM INTO` (a consistent copy while it is in use), then gzip-compressed and encrypted. The encryption key is derived from `TRAMLINE_SECRET_KEY`, which is needed anyway since the database's secrets are encrypted with it. The newest `TRAMLINE_BACKUP_KEEP` (default 72) are kept.
  - **Drills:** a daily drill fetches the newest snapshot and runs SQLite's integrity check on it.
  - **Status:** both show in Settings → Backups.
  - **Restore:** `pnpm --filter @tramline/web restore-control-plane` lists snapshots (`--list`), runs a drill (`--check`), or restores while Tramline is stopped (`--yes`, keeping the current database beside it).
  - **Why snapshots rather than Litestream:** they run in-process with no sidecar, and are encrypted before upload like every other backup. The trade-off is losing up to one interval (an hour by default) rather than seconds. Litestream can still come with the installer in Phase 9.
- **Deferred:** single uploads are capped at 5 GB (S3's limit for one PUT; multipart comes later); backups of databases in images other than the templates are archives, not dumps.

**4c: networking and environments ✅** (the TCP proxy moves to Phase 6)

- **Custom domains**, in a service's Networking settings:
  - **Ownership is proven before any traffic is routed:** a `_tramline.<domain>` TXT record must hold the domain's token. Tramline checks on demand and every few minutes for a week, and the UI shows the TXT and CNAME records to create.
  - **No hijacking:** hostnames are unique across the install, names under the generated base domain and Tramline's own address are refused, and on a local `localhost` install no existing generated name can be claimed.
  - **Serving:** once verified, the domain routes to the live deployment straight away and Caddy obtains its certificate. Its HSTS header covers that host only, never the domain's other subdomains (generated domains keep `includeSubDomains`).
  - **Local development:** `.localhost` names need no proof.
- **Duplicate an environment:** "Start from: a copy of …" brings every service's config and variables (sealed ones stay sealed) and the shared variables.
  - Database services always get **new credentials**, so environments never share a password. This now applies to plain new environments too, which previously had none.
  - Volumes, custom domains and generated domains are not copied.
- **Cron services** (deferred from Phase 2): with a cron schedule (five fields or `@daily`-style, in UTC), a deployment goes live with no long-running container.
  - At each due minute the control plane starts a one-off run container (`restart: never`) and records its exit code.
  - A slot that comes round while a run is still going is skipped; slots missed during downtime collapse into one run; a run is failed after 24 hours.
  - The deployment shows the next run, recent runs and **Run now**. Output goes to the deployment log, including for runs that finish between two agent passes.
  - Invalid schedules are refused at deploy.
- **Watch paths** (deferred from Phase 3b): gitignore-style patterns in Build settings.
- **Variables-only changes reuse the image ✅** (unit-tested): applying a change to variables alone, with the commit, repository settings and build settings unchanged and auto-deploy on, runs the image already built with its scan, rather than building again uncached (variables reach builds as secrets, so any change missed the cache). It builds anyway for variables frameworks bake in (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`, `REACT_APP_`, `NUXT_PUBLIC_`, `EXPO_PUBLIC_`), or when the service turns on **Rebuild when variables change**. **Rebuild** on a deployment (`POST /deployments/:id/redeploy {"rebuild": true}`, the MCP `redeploy` tool's `rebuild`) builds its commit again.
  - A push or poll deploys only if a changed file matches, in addition to the root directory.
  - `**` crosses directories, a pattern without `/` matches at any depth, and `!` excludes, with the last match deciding.
- **Postgres data browser:** a read-only "Data" tab on Postgres services lists tables and pages through rows, 50 at a time.
  - **How it runs:** the control plane builds the SQL and hands it to the node as a query job. It travels in memory only, alongside the desired state, and is never stored. The agent runs it with `psql` inside the database container, with the SQL passed in the environment.
  - **Safety:** every query is a `READ ONLY` transaction with a 5 s statement timeout. Table names must match the database's own list and are quoted, and long values are cut short.
- **TCP proxy → Phase 6:** the agreed design is TLS enforced by the database itself (Postgres and MySQL negotiate TLS inside their protocols, so a TLS-terminating proxy doesn't work with standard clients), plus an IP allowlist. Building that properly needs two things Tramline doesn't have yet: a fixed source address for proxied connections, so the database can require TLS from them without breaking internal apps; and a host firewall that sees real client IPs (Docker's port publishing can rewrite them). Both arrive with Phase 6's node hardening.

- **Exit:** add Postgres + an app that references `${{Postgres.DATABASE_URL}}`. The edge appears, the app connects over private networking, and data survives a redeploy. ✅ (4a)

### Phase 5: Agent access: API tokens + MCP server

**5a: API tokens, audit log and the MCP server ✅** (e2e in CI)

- **API tokens**, in Settings → API tokens:
  - **Format:** `tl_` plus 32 random bytes, shown once and stored only as a SHA-256 hash.
  - **Expiry:** 30 days, 90 days, a year, or never.
  - **Who it acts as:** the member who created it, in their organization. It stops working if they leave.
  - **Scopes:** `read` (every GET), `write` (stage changes) and `deploy` (deploy, redeploy, remove, run, restore and delete backups). Write and deploy each include read, so a token without `deploy` can only stage.
  - **Session only:** tokens can't create or list tokens, read the audit log, or touch backup storage or the GitHub app.
  - **Visibility:** members see and revoke their own tokens; owners and admins see and revoke everyone's.
- **Audit log:** every change through the API (any non-GET), by a person or a token, is recorded with the route, its parameters and the result. Owners and admins read it in Settings; events are kept for 90 days.
- **`packages/mcp`:** an MCP server (SDK 1.32.1) built only on `packages/client`, so an agent can do exactly what its token allows and never touches the database.
  - **Transports:** stdio (`TRAMLINE_URL=… TRAMLINE_TOKEN=… pnpm --filter @tramline/mcp start`), and stateless Streamable HTTP served by Tramline at `/mcp` with the token as a bearer.
  - **Tools:** `list_projects`, `list_environments`, `create_environment` (with `copyFrom`), `get_canvas`, `create_service` (image, repo or database), `update_service_config`, `set_variables`, `get_staged_changes`, `deploy`, `discard_changes`, `list_deployments` (scans summarised), `get_deployment` (with scan findings), `get_deployment_logs` and `get_bucket`; `create_service` makes self-hosted buckets, and `delete_service` takes a bucket's name to delete one with objects in it.
    - **Added since:**
      - `get_service_config`: a service's full config, applied and effective, so an agent reads before it patches.
      - `list_variables`: sealed values shown as `[sealed]`, with how to reference them and the variables Tramline provides, such as `TRAMLINE_PRIVATE_DOMAIN`.
      - Custom domains: `list_domains`, `add_domain` (its result lists the DNS records to make), `verify_domain` and `remove_domain`.
      - `redeploy`: restarts a service's latest deployment, or rolls back to an older one.
      - `delete_service`: immediate, in every environment.
      - Templates and nodes, with their phases.
      - Backups: `list_backups` (a service's volumes, their schedules and backups), `back_up_now`, `verify_backup` (a restore drill), `set_backup_schedule`, and `restore_backup`. To restore, the agent must name the service in `confirm`, and the backup must be that service's in that environment.
    - **Destructive:** `deploy`, `discard_changes`, `redeploy`, `delete_service`, `remove_domain` and `restore_backup` carry `destructiveHint`; reads carry `readOnlyHint`.
    - **Against the real API:** `apps/web/src/routes/mcp/tools.spec.ts` runs every tool in-process against the `/api/v1` route handlers with real tokens. It fails when a tool can't reach the API, when a token that should be able to use it is refused, or when a new tool has no case. It also pins which tools need `deploy` and which need `admin`.
    - **GET `/mcp`:** answers 405, since the server is stateless and pushes nothing. An empty event stream made clients reconnect and give up.
    - API errors (e.g. a missing scope) come back as tool errors the model can act on.
  - **Resources:** `tramline://environment/{id}/canvas` and `tramline://deployment/{id}/logs`.
  - **Prompt:** `deploy_repo_with_postgres`.
  - **Also new:** deployment logs have a JSON mode (`?format=json&tail=N`) for agents.
- **Exit:**
  - `e2e/mcp.e2e.ts`: a person creates a token in Settings. An MCP client over HTTP adds Postgres and an app, wires `DATABASE_URL` (the edge appears), reviews the staged changes, deploys and reads the logs, and the audit log shows it was the token.
  - Over stdio, a token without `deploy` stages a service but is refused the deploy.
  - Connecting Claude Code: `claude mcp add tramline --transport http https://<tramline>/mcp --header "Authorization: Bearer tl_…"`.

**5b: GitHub Actions OIDC, 2FA and passkeys ✅** (e2e in CI)

- **GitHub Actions OIDC** (no CI secrets), in Settings → GitHub Actions, for owners and admins.
  - **Trust rules:** trust a repository, optionally limited to a ref pattern (`refs/heads/main`, `refs/tags/v*`) and a GitHub deployment environment, with chosen scopes.
  - **The exchange:** a workflow posts its OIDC token, requested with this install's URL as the audience, to `POST /api/v1/oidc/github`. It names its organization (`"organization": "<id>"`), so only that organization's trust rules count; without it, a repository more than one organization trusts is refused.
  - **Verification:** RS256 only (no `none`, no HMAC), against GitHub's published keys, which are refetched when an unknown key appears. Tramline checks the issuer, audience, expiry and not-before, and that the repository, ref and environment match a rule.
  - **Renamed or re-created repos:** the rule pins the repository's numeric ID on first use.
  - **What the workflow gets:** a 15-minute API token with the rule's scopes, acting as the member who created the rule. Each exchange is audited, and expired tokens are cleaned up.
  - **New endpoint:** `POST /api/v1/services/:id/deploy { environmentId, commit? }` deploys a service as it is deployed now, at the exact commit CI tested.
  - **Example:** the Settings card shows a ready-made workflow step.
- **Two-factor authentication:** TOTP with backup codes, via better-auth's plugin, from Settings → Your account's security.
  - Enrolment shows a QR code (rendered as SVG, never injected markup) and the key, confirms a code, then shows the backup codes once.
  - Sign-in asks for a code, or a backup code, after the password.
- **Passkeys:** WebAuthn credentials tied to this install's hostname, via better-auth's passkey plugin. Add and remove them in Settings, and "Sign in with a passkey" needs no password.
- **Exit:** `e2e/security.e2e.ts`:
  - **2FA:** enrol with real TOTP codes, sign in with a code and with a backup code, and a wrong code is refused.
  - **Passkeys:** add one with Chromium's virtual authenticator, then sign in with it alone.
  - **GitHub Actions:** trust a repository in the UI, and the exchange refuses unsigned tokens.
  - Signature, claim, rule and pinning checks are unit-tested against a real RSA key.

**Later in Phase 5**

- OAuth for `/mcp`, so agents can sign in without pasting a token.
- Requiring 2FA for an organization.
- Tools for nodes and prices (`list_nodes`, `add_node`, `compare_prices`) arrive with Phases 6 to 8. `list_nodes` is there, and so are the node actions (`restart_node`, `resize_node`, `list_node_sizes`, `update_node`, `drain_node`, `move_services`, `list_moves`), with a token that has the `admin` scope (below). `add_node` still needs a person signed in.
- A one-off command in a service's container (`run_command`), for migrations and checks without a deploy. It needs its own design: an exec relayed through the agent, a scope of its own, and output that may hold secrets.

### Phase 6: Multi-node + adapter SDK + Proxmox adapter

Phase 6 is split in three: nodes and scheduling (6a), the mesh (6b), then adapters and Proxmox (6c).

**6a: nodes ✅** (verified on Docker with a second, Docker-in-Docker node; e2e in CI)

- **Enrollment:** an install admin creates a one-time **join token** under Nodes → Add node, optionally starting the node cordoned. The command it shows (`curl … /install.sh | sudo sh -s -- --url … --token …`) checks Docker and runs the agent as a container. The agent trades the join token for its own node token, saved with mode 600. Join tokens are stored as hashes, expire after an hour and work once.
- **The agent container** has no capabilities, no privilege escalation, a read-only filesystem and a PID limit. It still holds the Docker socket, so it is as powerful as root on the node, which is why nodes are managed only by install admins. (Admins became an explicit grant in the hardening pass below.) Later, the `admin` token scope let an install admin hand node actions to an agent: changing, draining, restarting and resizing nodes and moving services. None of these run a command on the machine. Only install admins can grant it, it lasts at most 90 days, it works only while its creator is still an install admin, and only on endpoints that ask for it. Adding and removing nodes still needs a person signed in. The image is built for amd64 and arm64 and published to GHCR with signed build provenance.
- **Scheduling:**
  - **Hard rules:** a service with a volume runs where its data is; a service pinned to a node (Settings → Run on) runs only there; cordoned nodes take nothing else; a memory limit needs that much room (CPU and memory requests since 7a).
  - **Preferences:** the node that built the image (anywhere else rebuilds the same commit), then the node already running the environment (its services share one Docker network until the mesh lands), then the least loaded node.
- **Nodes page:** status, CPUs, memory reserved by limits (and requests, since 7a), deployment count, and Cordon, Drain and Remove. **Drain** cordons the node and redeploys its stateless deployments elsewhere with no downtime. Services with data or a pin stay, and the drain says which. **Remove** refuses while anything runs there or keeps its data there, and revokes the node token.
- **Still to come:** CPU requests, metrics and node hardening checks. (Cross-node networking and edge nodes arrived in 6b; the scheduler still prefers to keep an environment together, which saves a hop.)

**6b: mesh ✅** (verified on Docker with a Docker-in-Docker node; e2e in CI)

- **WireGuard between nodes:**
  - **Keys:** each agent creates its own key pair. The private key stays on the node, and the control plane only sees public keys and hands out addresses in `10.231.0.0/16`.
  - **The mesh container:** it holds the tunnel in its own network namespace, with `NET_ADMIN` and no other capability. Nothing on the host changes: no routes, no firewall rules, no IP forwarding.
  - **Reaching a node:** a node with an endpoint (`--endpoint host:port` in the install command, or set on the Nodes page) is reached directly. Nodes behind NAT connect out to it, and two NATed nodes reach each other through it as a relay. The Nodes page says when a pair has no way through.
- **Private names across nodes, one TCP port at a time:**
  - **Links:** a tiny socat container on the consumer's node answers to the remote service's private name (e.g. `postgres.production.tramline.internal`) on that environment's network only. It forwards to the mesh container, which carries the connection to the service's node.
  - **Isolation:** environments stay isolated as they are on one node, and only a service's declared port crosses nodes.
  - **Ports:** each service gets the same mesh port everywhere, from a hash, so adding one never moves another.
- **Edge nodes:** an edge serves every public domain, forwarding over the mesh to the node a service runs on. The local node is an edge by default. Other nodes serve their own services' domains as before.
- **Isolation of failures:** if the mesh can't start, a node still runs its services and serves its routes.

**6b.2: TCP proxy ✅** (unit-tested; e2e in CI)

- **Live deployments only:** traffic from other nodes (links and edge routes) goes to a service's live deployment, so it moves only once a new deployment passes its healthcheck.
- **The TCP proxy for Postgres** (Settings → Networking):
  - **Off by default:** it opens only when switched on with an allowlist of addresses (`0.0.0.0/0` has to be written out).
  - **Ports:** each proxied database gets its own edge port from 30000, kept across deploys. Every edge node publishes it through a small locked-down container (no capabilities, read-only filesystem).
  - **TLS only:** addresses outside the allowlist are dropped before anything is read. A client's first message must ask for TLS, and the database must agree to it, so a plaintext session can't start. TLS ends in Postgres itself; the proxy never holds a key.
  - **The certificate:** Postgres gets a TLS certificate the agent creates on its node (ECDSA P-256, ten years, kept across deploys; the key never leaves the node). It comes with the proxy, so it starts on a deploy, never by surprise on an upgrade. Clients use `sslmode=require`.
- **Later:** MySQL, Redis and MongoDB through the proxy; `verify-full` with a downloadable certificate; TLS for connections inside an environment too.
- **Moved to Phase 7:** spreading a service's replicas across nodes, which belongs with CPU and memory requests and node pools.

### Hardening: the 2026-10-26 review

An outside review found 11 issues (1 critical, 7 high, 3 medium). They are fixed before 6c starts.

**Hardening 1 ✅** (unit-tested; e2e in CI)

- **R1 (critical), GitHub installations:**
  - **Ownership:** an installation ID only counts for the organization that connected it, checked when a source is set and again before any token is issued.
  - **Tokens:** they're restricted to the one repository a build needs, and go only to `https://github.com`. The agent also refuses to send one anywhere else.
- **R2, destructive operations:** deleting anything that runs (services, environments, projects, domains, backups) needs the `deploy` scope; `write` only stages and discards changes.
- **R3, install admins:** an explicit, stored grant. The first is claimed with a one-time setup token the server writes to its data directory; later ones are granted by an admin. Email addresses no longer grant anything, since Tramline doesn't verify them.
- **R5, node reports:** an agent's container and build reports count only for deployments assigned to its node. (A deployment's node never changes once scheduled, so no assignment generation is needed.)
- **R6, backups:**
  - Dumps and loads fail when any part of the pipeline fails (these images' `sh` has no `pipefail`), and Postgres restores and drills stop at the first SQL error.
  - Drills check their own verification queries.
  - Retention keeps the newest N _successful_ backups, and trims failures separately.
- **R7, sealed values:** deploys track which values came from a sealed variable through any chain of references, and record it on the deployment. Log masking uses that record plus today's seals, so a sealed value copied under another name is masked, old snapshots stay protected after a seal goes, and a new seal applies at once.
- **R8, logs:**
  - **Agent:** a byte-budgeted queue (the oldest lines are dropped first, with a note saying how many) and a line-size cap.
  - **Containers:** Docker log rotation on every container the agent runs.
  - **Control plane:** log files rotate at 10 MB, tails are read from the end of the file, and logs are deleted after 30 days.
- **R9, failed starts:** a container that fails to start is retried with backoff (10 seconds, doubling to 5 minutes), and at once when its spec changes.
- **R11, referenced values:** a deploy redeploys every service whose resolved variables changed (through another service's variable, a shared one, a chain of references, or a built-in), and the changes summary lists those services.
- **Also:**
  - The service panel and the variables editor ignore responses for a service or environment no longer shown.
  - Comments and `SECURITY.md` now match tested behaviour and state their trust assumptions: masking stops accidental disclosure only, builds share a builder, and there must be one control-plane process.

**Hardening 2 ✅** (unit-tested; e2e in CI)

- **R4, build isolation:**
  - **A builder per job:** every build and registry-image scan runs in a fresh rootless BuildKit container of its own, removed afterwards. BuildKit's process sandbox is on (with `/proc` unmasked, BuildKit's documented way to run rootless with it), so build steps run in containers of their own and can't see the builder, its tools or another job.
  - **Caches:** BuildKit's cache is a volume per organization; registry scans, which run no user code, share one.
  - **Tools:** Railpack, Trivy and Trivy's database sit on that volume, installed once per version and out of reach of build steps.
  - **Limits:** memory and processes. Memory was a fixed 4 GB; builds are now sized to their node (below), with `TRAMLINE_BUILD_MEMORY_MB` (4 GB by default) as the ceiling.
  - **Clean-up:** builders left behind by a previous run, and the old shared builder, are removed when the agent starts.
- **R10, job lifecycle:**
  - **Queues:** builds, scans and data jobs (backups, restores, drills) run through a job queue with explicit states and deadlines: 30 minutes for builds, 20 for scans, 2 hours for data jobs.
  - **Cancellation:** a build or scan the control plane stops asking for (timed out or removed) is cancelled. Its builder is removed, so the work really stops, and the next job starts.
  - **Data jobs:** after their deadline the queue moves on and the job is reported failed. A command still running inside a database container isn't killed yet.
- **R1, second part:** connecting a GitHub installation goes through GitHub's user authorization. The one-time code is traded for a user token, used once and never stored, and the installation must be among those that person can access. New apps ask during install; older ones are sent to authorize after setup and need their callback URL set.
- **Sign-up policy:**
  - **`TRAMLINE_SIGNUP=invite` (the default):** once the install has an admin, a new account needs an invite link from an organization's owner or admin. Links work once, expire after a week, and carry a role. Set it to `open` for anyone.
  - **Accepting:** a signed-in person who opens a link is asked to confirm before joining that organization, so no other site can send them through one and add them to an organization of its choosing.
- **Still to do:** disk limits for builds (a per-job quota needs a volume driver that supports one), and killing a timed-out command inside a database container.

**Later**

- **Backup code:** split `domain/backups.ts` by responsibility (storage settings, job planning, report handling, scheduling, retention), and share one implementation of the encrypted backup format between the agent and the control plane.
- **UI:** collection updates that roll back only their own change when they fail.
- **Efficiency:** coalesce reconcile passes instead of running one per agent report, cache desired-state planning by revision, and load environment state in batched queries, with query-count checks.
- **Resource accounting:** default requests and limits, capacity reserved for infrastructure, and per-organization limits (with Phase 7's requests).

**6c: adapters and Proxmox**

6c is split in three: the adapter contract and accounts (6c.1), the Proxmox adapter (6c.2), then metrics (6c.3).

**6c.1: adapter SDK and compute accounts ✅** (unit-tested; e2e in CI)

- **`packages/adapter-sdk`:**
  - **The contract:** what an adapter declares (credentials schema, capabilities) and does (validate, regions, offers, create, get, list and destroy machines). Adapter failures carry messages a person can act on.
  - **GPUs from the start:** an adapter says whether it has GPUs, and each offer carries the GPU model, count and VRAM alongside vCPUs, memory, disk, arch and prices (on-demand, spot, egress).
  - **Cloud-init:** a new machine installs Docker from its distribution's packages if needed, then enrolls with its join token.
  - **A fake adapter** for tests, and a **conformance suite** every adapter passes. It checks credentials, regions and offers, then runs a machine through its whole life: create, find it, enroll (optional), destroy twice, and check it's gone (no orphans).
- **`packages/adapters/manual`:** 6a's join command behind the same contract, built in and needing no account. It passes the conformance suite.
- **Compute accounts** (Nodes → Compute accounts, install admins only):
  - **The form** is generated from the adapter's zod credentials schema. Secret fields are stored encrypted and never shown again; left blank, they keep their value.
  - **Test connection** has the adapter check the credentials with the provider.
  - **Removing an account** is refused while it has nodes, so no machine loses the account that would destroy it.
- **Adding a node with an account:** pick a region and a size (GPU sizes included), and the adapter creates a machine that enrolls itself. Until it does, it's listed as waiting to enroll, or as never enrolled once its token expires, with a Destroy button either way. If the adapter fails, the join token goes too.
- **Removing a node** an adapter created destroys its machine first; if that fails, the node stays.
- **GPUs at hello:** agents report the NVIDIA GPUs their kernel driver describes, and the Nodes page shows them.
- **Tests:** `TRAMLINE_FAKE_ADAPTER=1` offers the fake adapter, and the e2e suite connects an account, tests it and creates a machine with it.

**6c.2: Proxmox ✅** (unit-tested against a fake Proxmox API over real HTTPS; conformance suite and exit run against a real Proxmox VE 9.1 host)

- **The `proxmox` adapter:** clones a cloud-init template (across hosts too), sets CPUs and memory per size, tags the VM `tramline` and starts it. Removing the node stops and deletes the VM with its disks. It only ever destroys VMs with that tag, and removes a clone it couldn't set up.
- **Enrolling without uploads:** Proxmox's API can't upload user data, so each VM's SMBIOS serial points cloud-init at its seed on Tramline (`ds=nocloud;s=…/api/agent/v1/seed/<id>/`). The seed is random, stored encrypted, and works only until the VM enrolls or its token expires.
- **Sizes and prices:** Small to X-Large, offered on each host that fits them. They're priced by their share of a host's memory from a $/month entered on the account (or $0).
- **TLS:** certificate chain, expiry and hostname validation always run; private hosts use a supplied CA certificate, with optional fingerprint pinning before the API token is sent.
- **The guide:** `docs/adapters/proxmox.md` covers the template, a least-privilege API token and connecting the account. The conformance suite runs against a real cluster when `TRAMLINE_PROXMOX_*` is set.
- **Also:** a machine that enrolls before its adapter has answered is still linked to its machine, so removing it destroys the VM.
- **Guest agent:** new VMs install and start `qemu-guest-agent` (best effort), so Proxmox shows their address and can shut them down cleanly.
- **Later:** using the guest agent's address in Tramline, GPU passthrough sizes, and creating the template from a cloud image in Tramline.

**6c.3: metrics ✅** (unit-tested; e2e in CI)

- **Sampling:** every 15 seconds the agent samples its machine (CPU, memory from `/proc`, which a container sees host-wide, and the disk Docker uses) and each workload container (CPU, memory without reclaimable cache, network). Docker's one-shot stats are counters, so each sample is the change since the previous one; a restart starts a fresh baseline.
- **Storage:** the control plane folds samples into 1-minute buckets as they arrive, on its own clock so a skewed node still lines up, and only for deployments placed on the reporting node. Each minute a job rolls them up into hours (the last two hours are recomputed, so it is idempotent). Minutes are kept for two days, hours for a month.
- **Charts:** a service's Metrics tab shows CPU, memory (against its limit) and network, summed over replicas, from 1 hour to 30 days. Each node gets CPU and memory charts and a disk meter. Charts have a crosshair tooltip, move through time with the arrow keys (an ARIA slider), and show the same numbers as a table.
- **Alerts:** built in, checked every minute: a node that stops reporting for 2 minutes, a node's disk or memory at 90%, and a service at 90% of its memory limit. Memory is averaged over 5 minutes, and alerts clear below 85%, so nothing flaps. They show on the Nodes page and in the service's Metrics tab, and post to `TRAMLINE_ALERT_WEBHOOK_URL` (Slack or Discord) when they open and resolve.
- **Later:** alert rules people define, per-organization notification channels, and disk usage per volume.
- **Agent updates:** moved to 7c, where they're done.

**Exit (6c) ✅** (run on 2026-10-29 against a Proxmox VE 9.1 host, with two Proxmox VMs as nodes): add a Proxmox account → "Add node" provisions a VM that enrolls itself. Two nodes (local + Proxmox VM): a service on node A reaches Postgres on node B by its private name, and draining a node reschedules stateless services. Proxmox passes the conformance suite.

### Phase 7: Cloud adapters, GPU nodes and node pools

Phase 7 is split in four: requests and spreading (7a), cloud adapters (7b), node pools (7c), then GPU nodes (7d). 7a needs no cloud account, and pools depend on it.

**7a: requests and spreading ✅** (unit-tested; e2e in CI)

- **Requests:** Settings → Deploy has a memory request and a CPU request (cores, e.g. 0.5) per replica, beside the memory limit. With no memory request, the limit is what's reserved. The database templates come with requests: Postgres and MongoDB 256 MB and 0.25 CPU, MySQL 512 MB and 0.25 CPU, Redis 64 MB and 0.1 CPU.
- **Packing:** every replica needs room for its requests on its node, and "least loaded" means the larger of the node's reserved memory and CPU shares. The Nodes page shows both.
- **Spreading:** replicas of a registry image spread over the nodes that can take them, fewest replicas first, and a deployment records the node of each replica. Each node runs only its own replicas and reports only for them; reports, logs and metrics about another node's replica are ignored. Draining a node moves the whole deployment onto the rest.
- **Staying together:** a built image is only on the node that built it, so source deployments keep their replicas on one node. So do services with a volume or a pin.
- **Traffic:**
  - **Private names:** a consumer on a node with a replica reaches that node's replicas.
  - **Other nodes:** a consumer elsewhere, or an edge, goes through the mesh, whose forward takes turns between the service's nodes and skips one that refuses a connection.
  - **Public domains:** each node with a replica serves the service's domain itself.
  - **Older agents:** they don't know the list of nodes and use only the first.
- **Later:**
  - Spreading built images, which needs the image on more than one node ✅ (7e: the image registry).
  - Spreading by zone or provider.
  - CPU limits.

**7b: cloud adapters**

- Further adapters on the same contract: **GCP Compute** first, then **Azure VMs**, **AWS EC2** and **Hetzner**. Each one is a package that passes the conformance suite, with no changes to core.
- **GCP** (`@tramline/adapter-gcp`, guide in `docs/adapters/gcp.md`):
  - **Account:** a service account JSON key, pasted or loaded from the file. The token exchange is done in-house (a signed JWT), with no Google SDK.
  - **Machines:** Ubuntu 24.04 VMs with cloud-init user data, a public address, no service account, the `tramline` label and network tag. Sizes: e2, n2, n2d, n4, c3 and c4 general-purpose types up to 16 vCPUs.
  - **Placement:** a region, and the first zone that has the size and room for it.
  - **Mesh:** a firewall rule for UDP 51820, and each VM offers the public address from the metadata server as its mesh endpoint.
  - **Prices:** hourly list prices from the Cloud Billing Catalog API (per-family vCPU and RAM rates for the offer's region, read page by page and cached for a day, or 10 minutes after a failure), and Premium Tier egress at $0.12/GB. The Cloud Billing API must be on in the project; without it prices are unknown and nothing else changes. Spot prices come from the "Spot Preemptible" SKUs (#61).
  - **Safety:** it only lists and deletes labelled VMs.
  - **Forms:** credential fields can be multi-line, with a file picker.
- **Azure** (`@tramline/adapter-azure`, guide in `docs/adapters/azure.md`):
  - **Account:** an app registration's client secret (tenant, client and subscription IDs), with Contributor on the subscription or the resource group. The token exchange is done in-house, with no Azure SDK.
  - **Machines:** Ubuntu 24.04 Trusted Launch VMs in one resource group (created if missing), with a throwaway SSH key and no password, so nobody can sign in. Sizes: B, D and E v4 to v6, and F v2 x86 sizes up to 16 vCPUs.
  - **The address first:** a static public IP is made before the VM, so cloud-init offers it as the mesh endpoint without a metadata lookup. Cloud-init comes in `customData`, which the metadata service never returns, so a container on the node can't read the join token.
  - **Network:** one virtual network and security group per region, with a rule for UDP 51820. An existing group keeps its rules.
  - **Safety:** everything carries the `tramline` tag, only tagged resources are listed or deleted, and a failed create removes what it made.
- **AWS** (`@tramline/adapter-aws`, guide and IAM policy in `docs/adapters/aws.md`):
  - **Account:** an IAM user's access key. Requests are signed with SigV4 in-house, and EC2's XML is read by a small linear-time parser, with no AWS SDK.
  - **Machines:** Canonical's latest Ubuntu 24.04 AMI in the region's default VPC, with a public address, an encrypted gp3 disk, and no IAM role or key pair. Sizes: t3, t3a, m6i, m7i, m7i-flex, m7a, c7i and r7i up to 16 vCPUs.
  - **Metadata:** IMDSv2 only, with a hop limit of 1, so containers on Docker's bridge network can't reach the metadata service (or the user data with the join token).
  - **Placement:** the region's first availability zone with room, trying the next when one is out of capacity.
  - **Prices:** on-demand Linux prices per size from the Price List Query API (`GetProducts`, one query per region for every size, cached in the process for a day; a failure is retried after 10 minutes), and $0.09/GB egress, AWS's published first-tier rate. Without `pricing:GetProducts` in the policy, prices are unknown and nothing else changes. Spot prices are the lowest current `DescribeSpotPriceHistory` price across the region's zones, cached for an hour (#61).
  - **Mesh:** a `tramline-mesh` security group allowing UDP 51820, and each instance offers its public address from the metadata service as its mesh endpoint.
  - **Safety:** instances and volumes carry the `tramline` tag, and only tagged instances are listed or terminated. The policy in the guide limits termination to tagged instances too.
- **Hetzner** (`@tramline/adapter-hetzner`, guide in `docs/adapters/hetzner.md`; unit-tested against a fake API, not yet verified on a real account):
  - **Account:** a project API token with Read & Write, sent as a bearer token with plain `fetch`, with no Hetzner SDK.
  - **Machines:** Ubuntu 24.04 servers (the x86 or Arm build, to match the size) with cloud-init user data, the `tramline=node` label, no IPv6, and a throwaway SSH key so Hetzner makes no root password. Sizes: each location's current server types up to 16 vCPUs, x86 and Arm, with their net hourly price there.
  - **The address first:** a Primary IPv4 is made before the server and deleted with it, so cloud-init offers it as the mesh endpoint without a metadata lookup.
  - **Mesh:** one `tramline-mesh` firewall per project, allowing only UDP 51820 in, applied to every server. Edge nodes also get `tramline-edge`, for TCP 80 and 443.
  - **Safety:** only labelled servers are listed or deleted, it won't use a firewall or SSH key with its names that it didn't make, and a failed create removes what it made.
- **Public access** (done first, so cloud machines can reach an install at home): the Nodes page shows where new nodes connect, and can set up a **Cloudflare tunnel** from an API token (Cloudflare Tunnel: Edit, DNS: Edit on one domain).
  - **What it creates:** a tunnel, its routes and a proxied DNS name, all through Cloudflare's API; anything that fails part-way is removed again. Removing it deletes both in Cloudflare (or forgets them, if Cloudflare can't be reached).
  - **What it carries:** only `/api/agent/` and `/install.sh`, so the dashboard stays private. Everything else on that hostname is a 404.
  - **The connector:** `cloudflared` runs on a chosen node, on the host's network, or by hand with a command shown once on request. The API token and tunnel token are stored encrypted.
  - **Order:** new nodes join through the tunnel, then `TRAMLINE_AGENT_URL` (new), then `TRAMLINE_URL`. Nodes that joined earlier keep the address they joined with.
  - **Not the default:** Cloudflare terminates TLS, so it sees the agent traffic. An install with a public address can use its own HTTPS instead.
- **Services through the tunnel:** a custom domain can be published through the tunnel instead of pointing DNS at edge nodes. Tramline creates the CNAME to the tunnel and the tunnel's route for it, so it's live at once with no open ports and no TXT step; making the record in a zone the install's token controls proves ownership.
  - **Serving:** the connector's node serves these on a plain-HTTP ingress listener bound to `127.0.0.1` (Cloudflare terminates TLS), relaying over the mesh to services on other nodes as an edge does. They never appear on the main listener, so no node asks for a certificate for them. Apps get `X-Forwarded-Proto: https`, and the visitor's address arrives in `CF-Connecting-IP`; forwarded headers aren't trusted, since service containers share networks with the ingress.
  - **Rules:** names must be in the tunnel's zone; only install admins can publish (it uses their token); the connector must run on a node whose agent reports `tunnel-routes`, and can't be moved to by-hand while anything is published.
  - **Cleanup:** the tunnel row remembers the records Tramline made, and a reconcile (after changes, and on the 5-minute schedule) deletes any whose domain is gone, e.g. with its service. Removing the tunnel unpublishes everything.

**7c: node pools**

- **Node pools ✅** (unit-tested against the fake adapter), on the Nodes page:
  - **A pool** is an adapter account, a region and one or more sizes, with a minimum, a maximum, an idle time (15 minutes by default) and an optional monthly spend cap. It serves every environment, or just one. Its machines take no other environment's work, and a pool whose environment is deleted takes none and shrinks to nothing.
  - **Growing:** every 30 seconds, a pool adds a machine when a deployment has been queued with nowhere to run, isn't tied to another node by its data or a pin, and fits the pool's size (90% of its memory, to leave room for the system). It adds one at a time, and waits for each to join and take the work. It never goes past its maximum or its cap (at 730 hours a month), and keeps its minimum.
  - **Shrinking:** a machine that has run nothing for the idle time is removed like any node: cordoned, its machine destroyed, then forgotten. One holding a service's data, serving as an edge node or running the tunnel's connector stays.
  - **Failures:** a provider error shows on the pool and backs off for 5 minutes. A machine that hasn't enrolled within an hour is destroyed.
  - **Guardrails:** creating a pool, raising its maximum or loosening its cap asks first, saying what it can cost a month.
  - **Removing a pool** drains its machines (deployments move to other nodes), destroys each once it's empty, and then the pool goes. It refuses while a machine holds a service's data.
  - **Leftover machines:** **Find leftovers** on a compute account lists machines with Tramline's tag that no node or enrolling machine accounts for, from `listNodes`, each with a Destroy button.
  - **Several sizes ✅** (unit-tested against the fake adapter, with a component test for the form): up to five per pool, kept cheapest first.
    - **Growing:** it adds the cheapest size that fits the deployment that has waited longest. When the cap can't cover that size, the next deployment in line gets a go. The minimum is kept with the cheapest size.
    - **Costs:** each machine counts at its own size's price, now and against the cap; the most it can cost is its maximum at its dearest size, which is what the guardrails confirm.
    - **Rules:** a pool's sizes either all have GPUs or none do, and a spot pool's all have spot prices.
    - **Changing them:** `PATCH /node-pools/:id` with `offers` replaces the sizes; machines it has keep theirs, and one whose size is gone counts at the dearest size. The Nodes page sets sizes when a pool is made.
  - Spot pools are under Phase 8 (opt-in spot), and GPU pools under 7d.
- **Agent updates ✅** (unit-tested): **Update agent** on the Nodes page, so nodes (and later pools) don't run old agents.
  - **How:** the agent pulls its own image again. If it's newer, it starts a short-lived helper from the new image, with only the Docker socket and no network. The helper renames and stops the old agent, starts a new one under its name with the same settings and state volume, and removes the old one once the new one has stayed up for 15 seconds. Otherwise it puts the old one back.
  - **Outcome:** kept in the state volume, so whichever agent runs afterwards reports it: up to date, updated from one image to another, or failed and why. One that doesn't finish within 15 minutes counts as failed.
  - **Moving with it:** the mesh container and TCP proxies run the agent's exact image ID, so they restart on the new image too. The spent join token is dropped from the new container.
  - **Versions:** published images carry their commit, which the Nodes page shows.
  - **Automatic ✅** (unit-tested): every `TRAMLINE_AGENT_UPDATE_HOURS` (default 6; 0 turns it off), the control plane makes the same request for each node that can update itself, so nobody has to. One node at a time, the longest waiting first, skipping nodes with a build, scan, backup, restore, drill or query running. The rollout waits while a node it updated in the last hour is offline. Checks that find nothing new don't show on the Nodes page.
  - **Older agents** (and ones not in a container) can't replace themselves. `install.sh --update` updates one once on the machine, keeping its identity and settings, and the Nodes page shows that command for them.
- **Updating Tramline from releases ✅** (unit-tested, and run for real from 0.1.0 to 0.1.1): replaces the Forgejo deploy.
  - **Releases:** the Release workflow builds both images for a commit CI passed on and publishes a GitHub Release with `tramline-release.json`, which pins them by digest. `latest` is the latest release; `main` is main.
  - **Checking:** twice a day the control plane asks GitHub for `TRAMLINE_UPDATES`'s latest release, and install admins see it on the Control Plane node, with **Update**. Only a release is offered one, and only a newer one.
  - **Doing it:** the agent Docker Compose runs next to the control plane (the control plane has no Docker socket) pulls both images, stops the control plane, copies its database aside with the old image, and starts the new one with the same name, settings, volume, network aliases and health check. Unhealthy within 5 minutes: the copy goes back and the old one starts again. Then the agent replaces itself with the release's, as an agent update does.
  - **Not yet:** other nodes' agents still follow `latest` on their own schedule, rather than the control plane's version.
- **Restarting a node's machine ✅** (unit-tested against each provider's fake API; not yet run against real accounts): for a node that ran out of memory or hung.
  - **Adapter SDK:** an optional `restart(creds, id)` with `capabilities.restart`; conformance checks the two agree, and restarts the machine once it has enrolled. A restart is a reset (GCP `instances.reset`, Hetzner `reset`, DigitalOcean `power_cycle`, Proxmox `status/reset`), or a reboot where that's what the provider has (AWS `RebootInstances`, which falls back to a hard reboot; Lightsail, Linode, Vultr, Azure and Lambda); a stopped machine is started instead. Every adapter but manual has it.
  - **Control plane:** `POST /nodes/:id/restart`, for install admins. The provider is asked in the background; the node records the action (`machineAction`): `working`, then `waiting` until its agent says hello again, which clears it. Past 30 minutes working or 15 waiting, it shows as failed with what to check. While it's under way the node isn't reported offline, and a spot machine stopped for it isn't taken for one its provider took back.
  - **UI:** **Restart** in the inspector and the node list, with a confirmation; an offline node whose adapter can restart it offers **Restart machine** prominently; a **Restarting** badge on the canvas.
  - **MCP:** `restart_node`. Nodes are the install's, so it needs an install admin signed in; API tokens are refused, as for other node changes.
- **Changing a node's size ✅** (unit-tested against each provider's fake API; not yet run against real accounts): for a node that keeps running out of memory.
  - **Adapter SDK:**
    - An optional `resize(creds, id, offer)` checks the size before it stops anything, stops the machine if it must, changes the size and starts it again.
    - `capabilities.resize` says whether it can shrink, whether a bigger size's disk grows the machine's for good, and whether stopping may change the public IP. Conformance checks the method and the flags agree.
  - **Adapters:**
    - GCP: stop, `setMachineType`, start.
    - AWS: `StopInstances`, `ModifyInstanceAttribute` instance type, `StartInstances`.
    - Hetzner: shutdown (power off after two minutes), `change_type` with `upgrade_disk: false`, power on.
    - DigitalOcean: shutdown (power off if it fails), `resize` with `disk: false`, power on.
    - Linode: `resize` with `allow_auto_disk_resize: false`, which migrates the machine.
    - Vultr: plan upgrade, only to the plans `upgrades` lists.
    - Proxmox: cores and memory, then a shutdown and start.
    - Lightsail, Azure, Lambda and manual have none.
  - **Control plane:**
    - `GET /nodes/:id/sizes` lists the region's sizes with prices, and why not for each one the machine can't move to: GPU sizes, another architecture, a smaller size where the provider only grows machines, a disk that can't shrink.
    - `POST /nodes/:id/resize { offer }` refuses spot, pool and GPU machines and providers without resize, and says to add a node of the size instead.
    - It runs in the background, like a restart (`machineAction` kind `resize`), and allows 45 minutes to come back, since Linode migrates.
    - The node's `offer`, and so its price, changes once the provider has done it.
  - **UI:**
    - **Change size** in the inspector opens a picker with monthly prices and the reason each greyed-out size can't be chosen.
    - The picker warns that the machine stops, that its IP may change on GCP and AWS, that a bigger disk stays, and how the price changes.
    - Machines that can't be resized say to add a node of the size instead.
  - **MCP:** `resize_node`, which needs an install admin, like `restart_node`.
- **Mesh endpoints follow the machine's address ✅** (unit-tested): a machine stopped and started (on GCP with an ephemeral IP, on AWS without an Elastic IP, on Azure with a dynamic one) comes back with a new public address, while its agent still offers the one cloud-init found when it was set up. Peers kept dialling the old one, so the node's services couldn't be reached through the tunnel or edge on other nodes.
  - **How:** whenever an agent says hello (it does as it starts, so after any restart), the control plane asks the provider for the machine's address. When it has changed, it's recorded (`publicAddress`), the mesh endpoint takes it in place of the agent's (same port), and peers get the new one with the next desired state.
  - **Precedence:** an endpoint an admin sets under the node's Settings stays as set (`meshEndpointPinned`); clearing it goes back to the agent's, with the provider's address. An agent configured with a name rather than an address keeps it. Nodes enrolled by hand, and machines behind NAT (no endpoint offered), are left alone.
  - **Old nodes:** nothing to do on them: it's the control plane that asks the provider, so agents already enrolled are covered once the control plane is updated.

**7d: GPU nodes**

- **GPU scheduling ✅** (unit-tested; not yet run on a real GPU):
  - **Agent:** it reads the NVIDIA GPUs from the driver, and reports whether Docker has the NVIDIA runtime (`Runtimes.nvidia`); GPUs without it aren't used. A container gets exactly its GPUs, as a `DeviceRequest` by index (what `docker run --gpus device=0,1` does). Containers without GPUs don't carry the field, so their spec hash, and the container, stay as they were.
  - **Services:** Settings → Deploy asks for GPUs per replica: a count, part of a model name (case-insensitive, so `a100` matches `NVIDIA A100-SXM4-80GB`) and a minimum memory per GPU. Memory unknown to Tramline never counts as enough.
  - **Placement:** only nodes with that many matching GPUs free take the service. Each replica is given its own GPUs, recorded on the deployment (`replicaGpus`) so they stay put. Work that needs no GPU keeps off GPU nodes while others have room. A deployment that can't be placed says what it waits for, including a node whose GPUs Docker can't use.
  - **Redeploys:** a new deployment takes unheld GPUs first, so with GPUs to spare it swaps with no downtime. When it can only get GPUs the old deployment holds (one GPU, say), the old one stops first, as with volumes.
  - **GPU memory:** the driver doesn't say how much a GPU has, so machines Tramline creates keep their size's GPUs (model, count, memory) from the provider; machines enrolled by hand have unknown memory.
  - **Pools:** a pool keeps its size's GPUs, and a GPU pool grows only for queued work whose request its size can meet. Its machines are cost-confirmed, capped and shut down when idle like any pool's.
  - **Later:** GPU memory from the hardware (NVML), sharing a GPU (MIG or time-slicing), AMD GPUs, and spot machines with checkpoints.
- **Neocloud adapters:** for providers that hand you a machine (VM or bare metal), starting with **Lambda**, then Crusoe, Hyperstack, CoreWeave bare metal and Vast.ai VMs, alongside the hyperscalers' GPU instances.
- **Lambda** (`@tramline/adapter-lambda`, guide in `docs/adapters/lambda.md`; unit-tested, not yet run against a real account):
  - **Account:** an API key, sent as a bearer token. Requests that hit Lambda's rate limit (one a second, one launch every 12 seconds) are retried after the wait it asks for.
  - **Sizes:** Lambda's instance types with room in the region right now, cheapest first, each with its hourly price and its GPUs (model, count and VRAM, read from Lambda's description by a linear-time parser). GH200 sizes are arm64.
  - **Machines:** Lambda's default image (Ubuntu with Lambda Stack: NVIDIA driver, CUDA, Docker and the NVIDIA container toolkit), so cloud-init in `user_data` skips installing Docker and only enrolls. Lambda requires an SSH key, so each account gets a throwaway `tramline-no-login` key whose private half is never kept.
  - **Mesh:** Lambda's firewall rules are one account-wide list, replaced on every write, so Tramline reads it, adds a UDP 51820 rule if none covers it, and writes back every rule it had. A node offers its interface's address as its mesh endpoint only when that port is open and the address is public. No edge nodes: the firewall can't open TCP 80 and 443 to one machine.
  - **Safety:** instances carry the tag `tramline=node`, and only those (or ones launched with only the throwaway key) are listed or terminated.
  - **Later:** per-instance firewall rulesets (attached at launch) could scope the mesh rule to Tramline's nodes and allow edge nodes; Lambda's docs don't yet say how they combine with the account-wide rules.
- **Spending guardrails ✅** matter more at GPU prices: a confirmation before provisioning, a spend cap per pool and idle shutdown come with every pool (7c), and opt-in spot with Phase 8. Checkpoints for training and batch jobs wait for Phase 8.7's buckets.
- **Later:** providers that run the container for you (RunPod pods and serverless, Modal, Vast.ai containers) can't run the agent, so they need a different "runtime adapter" contract. That waits until after Phase 8.

**7e: the image registry and build machines**

- **The image registry ✅** (unit-tested, the gate against a stand-in registry over HTTP and the clean-up script against Distribution's layout on disk; not yet run on real Docker): once two nodes are in the mesh, built images go to a registry one node hosts, so any node can run one without building it again.
  - **Where it runs:** on a node, not in the control plane. Nodes reach each other over the mesh, privately and with no limit on a request's size, while the control plane is often behind a tunnel that caps request bodies (layers can be far bigger), and it has no Docker to run a container with. Tramline picks the node next to the control plane (`local`), else the oldest that isn't a pool's or a spot machine, and keeps it; an install admin can move it (node Settings → **Image registry**). Moving it starts it empty: a service whose image was only in the old one builds again the next time it moves.
  - **How nodes reach it:** at `127.0.0.1:19500` on every node, so an image's name is the same wherever it runs. On the host the registry's gate listens there; elsewhere a small link (socat, no capabilities, read-only) forwards it over the mesh. Docker allows plain HTTP to a registry on loopback, and the mesh encrypts the rest.
  - **The registry:** CNCF Distribution (`registry:3.1.4`, pinned by digest) on a network only its gate shares, no capabilities, its storage on a volume on that node. Not backed up: every image in it can be built again from its commit.
  - **Who may do what:** the gate (the agent's own image in `registry-gate` mode) is the only way in. Each node signs in with a password of its own, made by the control plane, stored encrypted, and sent only to that node; the gate knows only their scrypt hashes, salted with the node's ID, and remembers credentials that signed in so a push's many requests don't each pay for one. Every node may pull the install's images (`tramline/<service>`); a node may push only to the services it's building, and tag only those builds; nothing deletes through it.
  - **Builds:** the agent pushes what it builds, then reports it by its digest there (`127.0.0.1:19500/tramline/<service>@sha256:…`), so the image that runs is exactly the one built and scanned. A push that fails twice more leaves the image on its node, as before, and says so in the build log.
  - **Placement:** a deployment whose image is in the registry can run on any node whose agent knows the registry, while its host is online: moving it (a drain, a pin, a node going away) no longer builds it again, and its replicas spread like a registry image's. Nodes with older agents still build again.
  - **Clean-up:** once a day, while nothing builds, the registry keeps the images of deployments still going and of each service's 50 newest deployments in each environment (what the deployments list offers to roll back to). The agent holds pushes off at the gate, untags the rest on disk, runs Distribution's garbage collection (without `--delete-untagged`, which would take the manifests an index names), and restarts the registry so it forgets the blobs that went. Builders remove every name an old image of theirs goes by, so it really goes.
  - **Older agents and single nodes:** nothing changes for them. The registry comes with an agent that knows it (`registry` among its features) and a second node in the mesh.
- **Moving services between nodes ✅** (unit-tested: the copy itself with real `tar` over TCP, the agents' side against a fake Docker, and the control plane end to end through desired states and reports; not yet run between two real nodes): an install admin picks services on a node and a node to move them to (**Move services** on a node, which shows for each whether it has data, its size and about how long it'd be down, and what's in the way; `POST /nodes/:id/move`, with `dryRun` to see what's involved first; MCP `move_services` and `list_moves`). Afterwards they're pinned to the target.
  - **Without data:** a new deployment pinned to the target starts before the old one stops, so it's never down, and pulls its image from the registry instead of building again.
  - **With data** (a volume, e.g. a database): the two agents copy the volume straight over the mesh, so the bytes never pass through Tramline. The receiving node runs a helper on its mesh network (the agent's own image, in `transfer` mode) that its mesh container forwards a port to; the sending node checks the helper answers, then stops the service and streams the volume as a tar archive (GNU tar, with owners' numeric IDs). A one-time token keeps other nodes from writing into the volume; the receiver refuses up front if it lacks the disk. Both ends hash the archive, and only when the hashes and sizes agree does the volume's home become the target and a new deployment start there. The service is down for the copy: about a minute per 2 GB, plus the restart.
  - **Consistency:** the service stays stopped from the copy on. A redeploy meanwhile waits; once the data has moved, the source runs none of the service's deployments even if its agent restarts, so the old copy never changes after it was copied.
  - **When it fails:** a copy that doesn't match, an agent that says it failed, a copy that makes no progress for 15 minutes, or a new deployment that doesn't come up within 30 minutes: the service goes back to where it was, from its untouched data there, with its old pin. The target's partial copy is deleted.
  - **Afterwards:** the source keeps its copy of the data for a day, as a way back, then deletes it.
  - **Checks first:** the target is online, has the memory and CPU the services reserve, the GPUs they need, the disk for their data (going by the newest backup's size), serves their environment if it's a pool's, isn't a spot machine for data, and the two nodes can reach each other over the mesh.
  - **Drain** asks first, and can **also move services with data, and pinned ones,** to a node you choose (`POST /nodes/:id/drain` with `moveTo`).

- **Build machines ✅** (unit-tested; not yet run on real machines): a node, or a pool, says what it does with builds from source (node Settings → **Builds**, or `builds` in the API):
  - **`any`** (the default): it builds its own services, as before.
  - **`only`, a build machine:** it takes every build and runs nothing else. A build there is pushed to the registry (it fails if the push does), goes back to the queue, and is placed like any deployment; the deployments list says which node built it. One build at a time on each, with the memory it has (#124). While build machines are online and the registry is up, builds wait for them ("Waiting for a build machine: … is building") rather than building where they'll run. Services already on a node that becomes one stay until they next deploy.
  - **`never`:** its services are built on another node with room and pulled, so a small machine never runs a build next to them. The same happens to a node that builds but hasn't the memory left for one: the build goes next door instead of waiting. Without the registry, `never` waits for a node that builds.
  - **Pools of build machines** grow for builds waiting for one (any size fits a build, which is sized to its machine) and shrink once idle, like any pool; other pools don't grow for those. A pool's machines follow its setting, which `PATCH /node-pools/:id` changes. A pool of build machines starts only once the registry is up, so on a one-node install keep its minimum at 1.
  - **Not yet:** scans of registry images still run where the service will; builds of an image that's only on its node (from before the registry) still rebuild where they run.

**Exit (7):** add a GCP/Azure account → deploy a service with no capacity available → a VM is provisioned, the service runs on it, and removing the pool cleans up the VM. A service asking for one GPU lands on a Lambda (or other GPU) node and sees the GPU with `nvidia-smi`.

### Phase 7.5: Containment, access logs and a hostile-tenant test

What a hostile workload tries, from a published account of one on another platform: it took credentials from inside its own container and asked the platform for every secret, tried the cloud metadata endpoint, asked what the stolen credentials could do, guessed internal names of databases and caches, and port-scanned the internal network (all 65,536 addresses, twice). That was about 24 scripted commands in 15 minutes; the app itself never ran. Tramline should block each step, and record it so the owner can see it happened.

- **Containment ✅** (unit-tested, with an end-to-end test against real Docker): the firewall container, its rules and what they allow are in SECURITY.md under Containment. Still to do: logging name guesses, which comes with detection.
- **Containment (as planned):**
  - **Metadata endpoint:** the agent drops traffic from service containers to `169.254.169.254` (and `fd00:ec2::254`), in `DOCKER-USER`. Today a GCP node has no service account, so there are no cloud credentials to steal. The cloud-init user data does carry the join token, but that token is single-use, expires, and is spent at boot. The block makes this safe by design rather than by luck.
  - **No platform credentials in a workload:** service containers never get an agent token, the Docker socket or a Tramline API token unless the user adds one as a variable, and no route on the agent or the web app trusts a request just because it comes from a container or mesh address.
  - **Egress policy:** by default, a container reaches its own environment's network, the internet and the services it references. It can't reach the node's LAN, the mesh range, other environments or the host's ports. Private ranges can be opened per service.
  - **Names:** only names in the service's own environment resolve to anything. Guessing another environment's `postgres` gets nothing, and the guesses are logged.
- **Detection ✅** (unit-tested, and the e2e test checks each attempt shows up):
  - **Counting:** the firewall sends each blocked packet through a chain per kind (metadata, private range, host) with a counting rule per service container, and counts each container's new outbound connections. The agent reads the counters every 10 seconds and reports what changed; a container opening 600 or more new connections a minute counts as a scan.
  - **Recording:** the control plane keeps them per deployment, kind and minute (only for deployments placed on the reporting node), for 30 days.
  - **Alerts:** a `service_security` alert opens while a service has had blocked attempts or a scan in the last 10 minutes, posts to the alert webhook, and resolves once it has been quiet for 10 minutes.
  - **Where:** the service's Metrics tab lists what each deployment tried and on which node, with **Stop deployment**.
  - **Not yet:** name guessing (Docker's embedded DNS logs nothing to count), distinct addresses rather than connection rate for scans, and node-level events such as failed SSH logins.
- **Detection (as planned):**
  - Blocked connections (metadata, LAN, mesh, other environments), counted per container from firewall log rules.
  - Scans: one container reaching many distinct addresses or ports in a minute.
  - Name guessing: a burst of failed lookups for private names.
  - Docker or agent API attempts from a workload.
  - Each shows the service, deployment and node, and can stop the deployment.
- **Access logs ✅** (unit-tested; the e2e test reads a request back from the Traffic tab): what is stored, who sees it, how addresses are resolved and named, and the retention and privacy settings are in SECURITY.md under Access logs. Alerts ✅: a burst of 401/403/404 answers to one address (50 in 10 minutes), scanner paths when one is answered with success or 20 arrive in 10 minutes (a few probes a day are normal on the internet), and a database reached through its TCP proxy from a new network once it has a day of history. Failed SSH logins ✅: read from the node's `auth.log` (or `secure`) by a read-only watcher container, one per connection, and shown to install admins on the Nodes page. Still to do: nodes that only keep the systemd journal, and traffic to addresses no service owns (a scanner trying a node's IP is dropped today).
- **Access logs (as planned):**
  - **HTTP:** Caddy's JSON access log on every ingress (time, host, method, path, status, duration, client IP, user agent), shipped by the agent like deployment logs.
  - **TCP:** the TCP proxy logs connections (source, port, duration, bytes).
  - **Who:** each IP is looked up in an offline IP-to-ASN database, so each request shows the network it came from, e.g. "Google Cloud" or a hosting provider, and no lookup leaves the install.
  - **Real client IPs** behind the Cloudflare tunnel or another proxy, from trusted proxies only.
  - **Traffic tab** per service: requests, filters, top IPs and networks, and a status breakdown.
  - **Alerts:** a burst of 401, 403 or 404 responses from one source, scanner paths (`/.env`, `/.git/config`, `/wp-admin`…), and a new network on a private service.
  - **Node events:** failed SSH logins from the node's journal.
  - **Retention and privacy:** configurable retention (14 days by default), size caps, sampling of successful requests on busy services, admin-only access, and an option to anonymise IPs.
- **Hostile-tenant test ✅** (`e2e/hostile.e2e.ts`, against real Docker in CI): a busybox workload hunts its environment and files for platform tokens and the Docker socket, asks the GCP, AWS and Azure metadata endpoints, tries Tramline's API, the agent's port, Docker's API and SSH on the host, guesses another project's private names and tries its container's address, and opens 800 connections across the mesh, LAN and CGNAT ranges. Each gets nothing, and the attacker's service shows metadata, private, host and scan events with a `service_security` alert. The agent API refuses forged node and join tokens. A scanner hitting another project's public domain for `/.env`, `/.git/config` and the like shows on that service's Traffic tab with its network's name (from a fixture table) and opens a `traffic_scanner` alert. Not yet: running it on real GCP, Azure and AWS nodes in the opt-in cloud tests.
- **Hostile-tenant test (as planned, a pen test in CI):** an e2e test deploys a container that runs the same steps: environment and file credential hunting, metadata requests, the Tramline and agent APIs with what it found, Docker socket probes, guesses at other environments' names, and a scan of the node, mesh and LAN ranges. It asserts that each step is blocked and that each shows up as an event. It also runs against real GCP, Azure and AWS nodes in the opt-in cloud tests.
- **Exit:** the hostile-tenant container gets nothing, its owner sees each attempt on the service's security events with an alert, and a scan from the internet shows on the Traffic tab with its network's name.

### Phase 8: Price engine and placement

- **Price catalog and comparison ✅** (unit-tested; the e2e test compares and creates a machine with the fake adapter):
  - **Catalog:** `price_offer` keeps each account's sizes and prices per region, from `listOffers`. A region is kept while a node pool uses it or someone compared it in the last 30 days. It's refreshed daily, a few regions every 10 minutes; a failed refresh is retried after an hour and keeps the old prices.
  - **Placement:** for vCPUs, memory, architecture and GPUs (matched the way the scheduler matches them), it lists nodes with room first, then every size that fits across accounts and regions, by monthly price (730 hours). It can rank by spot prices, and sizes without a price come last.
  - **UI:** **Where should this run?** on the Nodes page, with regions added per account and **Create node** on each size.
  - **Egress:** a GB-a-month traffic-out figure adds each size's egress at its provider's rate to the monthly price it's ranked by. Sizes whose provider gives no rate say so.
- **$/mo per service and project ✅** (unit-tested; the e2e test enters a node's cost and sees a service's share):
  - **Node costs:** a machine an account created keeps its region and size, and is priced from the catalog (or its pool's price). Any node can have a monthly cost entered on the Nodes page, which wins.
  - **Service costs:** a service pays for the larger of the CPU, memory and GPU share it reserves on each node it runs on. What nothing reserves isn't charged.
  - **Where:** the project header shows the environment's monthly cost with a breakdown per service. The API has `GET /environments/:id/costs` and `GET /projects/:id/costs`, per environment.
- **Spend so far ✅** (unit-tested): every 5 minutes, each node's and service's monthly cost is added to the day's `node_spend` and `service_spend`, for the time that passed (a gap while Tramline was stopped counts 10 minutes at most). This month's totals show per node, service, environment and project. Node spend is kept by name, so it outlives the node. Days are kept for 400 days. It's metered from Tramline's own prices, not read from providers' billing APIs.
  - **Hetzner in dollars ✅** (#57): converted at the ECB's daily reference rate.
- **Opt-in spot ✅** (unit-tested against the fake adapter; not yet run on a real provider):
  - **Adapters (#61):**
    - GCP, Azure and AWS make spot machines when `NodeSpec.spot` is set. GCP uses a Spot VM, Azure a Spot priority VM with eviction set to Delete, and AWS a one-time spot request that terminates on interruption.
    - Each prices its sizes at spot rates.
    - A reclaimed machine is deleted, so the provider no longer lists it.
  - **Services:** Settings → Deploy → **Spot machines** lets a service run on them. Services with a volume never do: their data would go with the machine.
  - **Pools:** a pool can be a spot pool, priced and capped at the spot price.
    - Its machines take only services that allow spot, and it grows only for those.
    - Services that allow spot go to spot machines first, so on-demand nodes stay free for other work.
    - **Create node** in the comparison makes a spot machine when it quoted a spot price.
  - **Taken back:**
    - A spot machine offline for 90 seconds is looked up at its provider. If it's gone (or stopped), the node is marked as taken back and costs nothing from then on.
    - Its services move elsewhere, as when draining. Its pool stops counting it and grows a replacement in the same pass.
    - The node is removed once nothing is left on it.
  - **Notices ✅** (unit-tested against fake metadata services; not yet run on a real provider): the work moves before the machine goes.
    - **Watching:** each adapter says how its spot machines hear (`capabilities.spotNotice`): AWS's IMDSv2 `spot/instance-action` (two minutes' notice), GCP's `instance/preempted` (about 30 seconds) or Azure's Scheduled Events `Preempt` (at least 30 seconds). On a spot machine, the agent runs a spot watcher (its own image, host network, no capabilities, nothing mounted) that asks every 5 seconds.
    - **Acting on it:** the agent reports the notice, and the node is taken back at once: it costs nothing from then on, its work moves as when draining while it still runs, and its pool grows a replacement in the next pass. The 90-second offline check stays, for machines that go without notice or with an older agent.
  - **Not yet:** checkpoints for training and batch jobs (with Phase 8.7's buckets).
- **Budget VPS adapters ✅:** small, cheap machines for light services, edge nodes and pool minimums. Each one is a package on the same contract that passes the conformance suite. Entry prices as listed today:
  - **Vultr** (`@tramline/adapter-vultr`, guide in `docs/adapters/vultr.md`; unit-tested against a fake API, not yet verified on a real account):
    - **Account:** an API key sent as a bearer token with plain `fetch`, no SDK. Vultr keys can't be scoped, so the guide limits them by Access Control (an IP allowlist) instead.
    - **Machines:** Ubuntu 24.04 instances (the image looked up in `GET /os`) with cloud-init user data, the `tramline` tag, the node's name as label and hostname, no IPv6 and no backups. Vultr always sets a root password; the activation email is off and cloud-init locks it. Sizes: each region's Cloud Compute and Optimized Cloud plans up to 16 vCPUs, from $3.50/month; the IPv6-only plans (from $2.50), GPU plans and block-storage VX1 plans are left out.
    - **Prices:** `cappedHourly` over the region's own price (`location_cost`), the plan's `bandwidth` as included traffic out, and $0.01/GB past it, Vultr's published overage rate.
    - **The address:** read from Vultr's metadata service in cloud-init, rather than reserving one first ($3/month each). `createNode` waits up to two minutes for it so the node shows it from the start.
    - **Mesh:** a `tramline-mesh` firewall group allowing only UDP 51820 in. An instance has one group, so `setEdge` moves an edge node to `tramline-edge` (UDP 51820, TCP 80 and 443) and back.
    - **Safety:** only tagged instances are listed or deleted; a group counts as Tramline's only with its name and a rule noted `tramline`; a failed create deletes its instance. No `resizeDisk`: a Vultr disk comes with its plan.
  - **AWS Lightsail** (`@tramline/adapter-lightsail`, guide and IAM policy in `docs/adapters/lightsail.md`; unit-tested against a fake API, not yet verified on a real account):
    - **Account:** an IAM user's access key. Lightsail's own JSON API, not EC2's, signed with the AWS adapter's SigV4 code (now `@tramline/adapter-aws/sigv4`, checked against AWS's published test vectors), with no AWS SDK.
    - **Sizes:** each region's active Linux bundles with a public IPv4 address, up to 16 vCPUs, from $5/month (the $3.50 bundles are IPv6-only, so they're left out). Hourly prices are the monthly price over 744 hours, as Lightsail publishes them, capped at the monthly price; each size includes its plan's traffic, with the region's overage rate past it.
    - **Machines:** the region's Ubuntu 24.04 blueprint, IPv4 only, in the first availability zone with room. The user data is the enrollment script as a shell script, since Lightsail runs launch scripts after one of its own. A throwaway `tramline-no-login` key replaces Lightsail's default key pair, and the metadata service takes IMDSv2 tokens only, one hop.
    - **Ports:** once an instance runs, its firewall is set to UDP 51820 only, closing the SSH Lightsail opens; edge nodes also get TCP 80 and 443. Disks can't grow in place on Lightsail, so `diskResize` is off.
    - **Safety:** only instances tagged `tramline=node` are listed, deleted or changed, the policy limits deletes and port changes to them, and a failed create deletes the instance.
  - **DigitalOcean** from $4/month (`@tramline/adapter-digitalocean`, guide in `docs/adapters/digitalocean.md`; unit-tested against a fake API, not yet verified on a real account):
    - **Account:** a personal access token (Full Access, or the custom scopes in the guide), sent as a bearer token with plain `fetch`, with no DigitalOcean SDK.
    - **Machines:** Ubuntu 24.04 Droplets with cloud-init user data, the `tramline` tag, public IPv4, no IPv6, no web console agent, and a throwaway SSH key so DigitalOcean emails no root password. Sizes: each region's available x86 sizes up to 16 vCPUs; GPU Droplets are left out.
    - **Prices:** the hourly price or the monthly cap ÷ 730, whichever is lower; the size's included transfer (1 TB = 1,000 GiB, counted as 1,000 GB), and $0.01/GiB past it. Transfer is pooled across an account's Droplets, so the per-machine figure is conservative.
    - **The address:** the Droplet's own public IPv4, read from the metadata service by cloud-init. No reserved IP: it can only be assigned once the Droplet runs, and replies to traffic on it leave from the Droplet's own address.
    - **Mesh:** one `tramline-mesh` cloud firewall per account, allowing only UDP 51820 in, applied by tag. Edge nodes are added by ID to `tramline-edge`, for TCP 80 and 443.
    - **Safety:** only tagged Droplets are listed or deleted; firewalls and the SSH key have no labels, so it only uses ones whose contents match what it makes; a failed create removes the Droplet.
    - **Not supported:** growing a disk (DigitalOcean only grows one by moving the Droplet to a bigger size, powered off, for good) and spot machines.
  - **Linode (Akamai)** from $5/month (`@tramline/adapter-linode`, guide in `docs/adapters/linode.md`; unit-tested against a fake API, not yet verified on a real account):
    - **Account:** a personal access token with Read/Write for Linodes and Firewalls, sent as a bearer token with plain `fetch`, with no Linode SDK.
    - **Offers:** regions that are up with Linodes, Cloud Firewalls and the Metadata service (cloud-init's user data needs it). Sizes are the region's plans up to 16 vCPUs that it doesn't mark unavailable, without GPU or accelerated plans, at the region's price where it has its own, capped at the monthly price ÷ 730. Each carries its included transfer and the region's overage rate from Linode's API.
    - **Machines:** Ubuntu 24.04 Linodes with cloud-init user data through Metadata and the `tramline` tag. Linode requires a root password, so each gets a long random one that's never kept, plus a throwaway SSH key; cloud-init turns off SSH password sign-in and locks the password.
    - **Mesh:** the `tramline-mesh` Cloud Firewall (inbound DROP, UDP 51820 only) is attached at create. A Linode can be in only one firewall, so edge nodes are moved into `tramline-edge` (the mesh rule plus TCP 80 and 443) and back, in one call that replaces the Linode's firewall.
    - **Safety:** only tagged Linodes are listed or deleted, firewalls are only used when Tramline made them, a Linode behind someone else's firewall is left alone, and a failed create deletes what it made.
    - **Not supported:** disk resizing (a Linode's disk can't outgrow its plan) and spot.
  - **What to check for each:**
    - These providers bill hourly up to a monthly cap, so a size's hourly price is its monthly price ÷ 730 when that's lower.
    - The cheapest plans can be IPv6-only or limited to a few regions. The mesh and edge nodes need IPv4, so sizes say which they have.
    - 512 MB to 1 GB of memory leaves little room once Docker and the agent are running, so placement counts that overhead.
    - Included transfer: most plans include some traffic out each month, so the egress estimate charges only what's past it.
  - **Ready in core ✅** (unit-tested):
    - An offer can say how much traffic out it includes a month (`includedEgressGb`), and the comparison charges only what's past it.
    - A new machine is judged by the memory it leaves for services: a tenth is kept back for the system, Docker and the agent, and never less than 256 MB. So a 512 MB size takes 256 MB of requests and a 1 GB size 768. Pools use the same rule; nodes already running are still judged by the scheduler as before.
    - `cappedHourly` in the adapter SDK prices an hour at the monthly cap ÷ 730 when that's lower.
    - Sizes without a public IPv4 address are left out: the mesh and edge nodes need one.
- **As planned:**
  - Catalog sync jobs call each adapter's `listOffers`, GPU offers included, so the same card can be compared across providers. Behind them: AWS Price List Query API (already in the AWS adapter), GCP Cloud Billing Catalog API, Azure Retail Prices API (public), Hetzner API, and a Proxmox cost entered by the user. Results are cached in `price_offer` (vcpu, mem, arch, on-demand/spot $/hr, egress $/GB, fetchedAt).
  - Placement engine: requirements (cpu/mem/arch/region constraints) → use existing capacity first (zero marginal cost) → otherwise ranked offers, including an egress estimate for cross-group traffic.
  - UI: a "Where should this run?" comparison when creating node pools, a $/mo estimate per service and project, actual usage cost tracking, and opt-in spot for stateless services.
- **Exit:** for a given set of service requirements, Tramline shows a ranked provider/region/instance list with monthly cost and provisions the chosen option in one click.

### Phase 8.5: Tramline Templates

A gallery of ready-to-go infrastructure: pick a template, and a whole stack lands on the canvas with its services, volumes, references and generated secrets wired up. Review it, then deploy it in one click.

- **The format:** a template is a versioned `tramline.json` (Phase 9's config-as-code format, pulled forward):
  - **Contents:** services, images pinned by digest, volumes, ports, public domains, healthchecks and start order.
  - **Variables:** `${{Service.KEY}}` references, plus generated values: random secrets, and secrets derived from others, like JWTs signed with a generated key.
  - **Questions:** a few to ask on install, e.g. a site URL or an SMTP host.
- **Templates ✅** (unit-tested; the e2e test adds n8n as a new project and Uptime Kuma to an empty canvas):
  - **The format** (`Template` in `@tramline/contracts`):
    - **Services:** an image pinned by digest, deploy, networking and volume settings, and a canvas position. A service can be marked as a database, so it's backed up with the engine's dump and can have the TCP proxy.
    - **Variables:** plain values, `${{ service.KEY }}` references to the stack's other services (renamed on install to match the canvas), and `${{ answers.KEY }}` for the answers.
    - **Generated values:** random secrets, and HS256 JWTs signed with one of them. They're new in each environment and sealed unless marked public.
    - **Questions:** each can be required, have a default, or be secret (a password field, and the answer is sealed).
    - **Notes:** shown once it's installed.
  - **Config files:** a service's deploy settings can carry files (up to 20 of 64 KB each). The agent writes them into the container before it starts, and `${{ KEY }}` in them is the service's own variable, resolved when it deploys.
  - **Install:** its services are added staged in every environment, or deployed straight away in one. An API token needs the `deploy` scope for the second.
  - **Where:**
    - **Projects → From a template** makes a project for it.
    - On a canvas: **Template…** in the right-click menu, each template by name in ⌘K, and **Start from a template** on an empty canvas.
    - The dialog shows the services (which ones are public or have a volume), what they reserve, the questions, and **Add to canvas** or **Deploy**, warning when deploying also sends other staged changes.
  - **API and MCP:** `GET /templates`, `POST /projects/:id/templates`, and the `list_templates` and `add_template` tools.
  - **In the gallery:** Supabase, Convex (with an admin key issued without SSH), n8n (with its own Postgres), Forgejo (with its own Postgres and an Actions runner) and Uptime Kuma.
  - **Start order ✅:** a service lists the ones it starts after (`deploy.dependsOn`). It's placed once they're online, and one that crash-loops while they finish starting gets a grace period rather than counting as failed.
  - **Private dashboards ✅** (#77): a service with a port and no public domain, like Supabase's Studio, has an **Open** button. It gets an address of its own (through the tunnel, or under the base domain), and the edge lets in only people still in the organization, each with a key of their own for 12 hours.
  - **Pre-deploy command ✅** (#78): runs once, before a deploy's replicas start, e.g. migrations.
  - **Your own templates ✅** (unit-tested; the e2e test uploads one, installs it, saves an environment as another and deletes one): **Save as template…** in the environment menu turns an environment into a template for the organization's gallery.
    - **Exporting:** images are pinned to the digests they last ran, references are rewritten to the template's keys, and start order goes with them. Sealed variables, and unsealed ones named like credentials, become secrets generated on install. Shared variables become questions. Services built from source or never run are left out, and listed.
    - **Organization-private:** stored per organization (`organization_template`), listed after the gallery, installed like any other, and invisible elsewhere. They never take a gallery template's id, and saving over one bumps its version. A `tramline.json` can also be uploaded or downloaded.
    - **API and MCP:** `POST /environments/:id/template`, `POST /templates`, `DELETE /templates/:id`, `GET /templates/:id/source`; `save_environment_as_template`.
  - **Not yet:** the AI sandbox.
- **Supabase ✅** (not yet deployed end to end; that's the exit test):
  - **The stack:** Supabase's Postgres, Auth, PostgREST, Realtime, Storage (files on a volume), postgres-meta, Studio and Kong 2.8.1, after Supabase's own Docker setup. Kong's config and the database's setup SQL are config files.
  - **Kong:** routes Studio, the dashboard, `/pg/` and Realtime's tenant API nowhere, so only the Supabase API is on its public domain.
  - **Generated per environment:**
    - the JWT secret, with the anon and service_role keys signed with it;
    - the database password;
    - Realtime's keys and pg-meta's key;
    - Storage's S3 keys;
    - a seed for pgsodium's root key, which the database writes on each start, so Vault secrets survive a new container.
  - **Edge Functions ✅** (#76): the functions runtime, behind Kong.
  - **Left out:** imgproxy, Logflare and Vector, and Supavisor.
- **Supabase (as planned):**
  - **The stack:** Postgres, Auth (GoTrue), the REST API (PostgREST), Realtime, Storage, the meta API and Studio, behind its Kong gateway.
  - **Generated values:** the JWT secret, and anon and service-role keys signed with it.
  - **Reaching it:** one public domain on the gateway, and Postgres through the TLS-only TCP proxy for outside tools.
  - **Security:** Studio has no login of its own, so it is never given a public domain. It stays private, reachable through Tramline itself (**Open**, signed in, as above).
  - **Backups:** the Postgres volume is backed up like any database.
- **Mail server ✅** (its images tested under Tramline's own restrictions; not yet on a real VPS): docker-mailserver with Roundcube webmail, rather than Mailcow, whose own containers need privileges on the host.
  - **Ports:** SMTP (25, 465, 587) and IMAP (993) open straight on the machine chosen, so the server sees each client's address.
  - **Certificate:** the ingress gets the mail name's certificate, and the agent gives it to the container, again after each renewal.
  - **Sending:** directly, or through a relay. The log warns when port 25 is blocked.
  - **Mailboxes:** a tab on the service adds and removes them, resets passwords and manages aliases. The rest of the server's settings stay at their defaults, on purpose.
  - **DNS:** the log lists the records to add, and the **Run a mail server** guide goes through them.
  - **Forwarded ports ✅:** any service's public ports can open on another machine, which passes connections on over the mesh, with each client's address (PROXY protocol) and the check for its certificate.
  - **At home behind a VPS:** the template can open its ports on another machine, and adds a service there that sends its mail. Postfix is told each client's address, so no address may relay without signing in.
- **AI sandbox third:** small, short-lived, isolated machines for running code an AI agent wrote (code interpreters, agent tools, evals). It's a node runtime and an API more than a stack, and it builds on 7.5's containment, since every sandbox is a hostile tenant by design:
  - **Isolation:** gVisor (`runsc`) as a second container runtime, which the agent installs on nodes marked for sandboxes. Each sandbox gets its own user-space kernel. By default it has no network; an egress allowlist is opt-in. It never reaches the mesh, the LAN or the metadata service, and has CPU, memory, disk and wall-clock limits.
  - **Fast to start:**
    - A warm pool of paused sandboxes per image, kept on sandbox nodes with the image already pulled. Claiming one is an unpause, aiming for under a second from request to first command.
    - Small base images (Python, Node, a shell), and custom images from any build.
    - **Later:** Firecracker microVMs with snapshot restore, on nodes with KVM (bare metal, or Proxmox with nested virtualisation), for a hardware boundary.
  - **Driven by API, not the canvas:**
    - Create, run a command (output streamed), read and write files, and destroy, with a time-to-live that destroys it anyway.
    - API tokens with a sandbox scope, and MCP tools, so an agent can run code in one directly.
    - Each project's canvas shows its pool, not each sandbox.
  - **GPUs optional:** CPU by default, since most agent code doesn't need a GPU and a warm pool on GPU nodes is expensive. A sandbox can ask for a GPU and lands on a 7d GPU node, where gVisor's `nvproxy` passes the NVIDIA device through. Sharing one GPU between sandboxes (MIG or time-slicing) comes later.
  - **Spending:** the pool size, the time-to-live and 7d's idle shutdown are the guardrails, and every sandbox's runtime is metered per project.
- **Then:** more stacks on the same format (e.g. Plausible, Metabase, Grafana with Prometheus).
- **Security for all templates:**
  - Images are pinned by digest and scanned like any other.
  - Generated secrets are sealed by default.
  - A template can't ask for anything a hand-built service couldn't: no host mounts, no privileges.
- **Exit:** "Supabase" from the gallery deploys a working stack. Its Auth and REST endpoints answer on the gateway's domain, an app on the canvas reaches it through references, and the data survives a redeploy. "Mail server" deploys on a node with a static IP, and sends and receives a test message that passes SPF, DKIM and DMARC. An AI sandbox runs its first command within a second of being asked for, the 7.5 hostile-tenant suite run inside one is blocked at every step, and a GPU sandbox sees its GPU with `nvidia-smi`.

### Phase 8.7: Storage services (S3-compatible buckets)

A bucket you put on the canvas, like a database: S3-compatible object storage, added from the command palette (**Bucket**) and wired to other services with references. You choose where it lives: a provider's object storage, or a self-hosted one on any node.

**What shapes it: whether a provider can give each service its own key, limited to one bucket.**

| Where                 | Keys                                                                                                                                                         | Decided                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| AWS S3                | One per service: an IAM user per key, under a fixed IAM path and a permissions boundary the adapter must attach, so a leaked adapter key can't make an admin | Per service                                                                                |
| Google Cloud Storage  | One per service: a service account per key, an HMAC key, permission on that one bucket                                                                       | Per service                                                                                |
| DigitalOcean Spaces   | One per service: limited keys through the API                                                                                                                | Per service                                                                                |
| Linode                | One per service: limited keys, read or read/write per bucket                                                                                                 | Per service                                                                                |
| Lightsail             | At most two keys per bucket, so services share one                                                                                                           | Shared, labelled                                                                           |
| Hetzner               | Keys are made only in the console and cover every bucket in the project                                                                                      | One key you paste in once, for a Hetzner project used only by Tramline; labelled as shared |
| Vultr                 | One key for a whole subscription, and each subscription is billed monthly                                                                                    | Self-hosted only                                                                           |
| Azure                 | Blob Storage doesn't speak S3                                                                                                                                | Self-hosted (Garage) on Azure machines; a Blob driver later                                |
| Self-hosted, any node | Garage, with per-bucket permissions on each key                                                                                                              | Per service                                                                                |

Self-hosted buckets run **Garage**, not MinIO: MinIO's free edition stopped publishing images in October 2025 and went into maintenance mode in December.

- **A new kind of service, `bucket`:** one per environment, like a database. A copied environment gets a new, empty bucket.
- **Each service gets its own key** (where the provider allows): referencing the bucket gives a service `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`.
  - The key belongs to that service, is made when it deploys, and is sealed.
  - It's revoked once the reference is gone and the old deployment has stopped.
  - Deploys gain a "getting credentials" step before placement, because making a key is a slow provider call.
- **Self-hosted:** Garage runs as an ordinary container on the environment's network, its data on a volume, placed and backed up like any other.
  - Tramline makes the keys and sends them in the desired state; the agent loads them into Garage by running commands inside the container, so Tramline never connects to the node.
- **Adapter SDK:** an optional storage capability (create, delete and empty a bucket, issue and revoke keys, usage). Each adapter says which kind of key it gives: per service, per bucket, or account-wide.
- **Secure by default:**
  - Buckets are private and public access is blocked (AWS's public access block, enforced public-access prevention on Google Cloud).
  - Provider buckets are encrypted at rest. Garage has no encryption at rest of its own, so a self-hosted bucket is as encrypted as its node's disk, and the UI says so.
  - Keys are stored encrypted and are write-only in the API.
  - Deleting a bucket that still has objects needs its name typed.
- **Order of work:**
  1. **Foundation and self-hosted ✅:** the storage contract and a fake adapter for tests; the bucket service kind and its tables; the canvas node, the **Bucket** palette entry and Garage; per-service keys and the deploy credentials step.
  2. **Providers with per-service keys ✅:** AWS, Google Cloud, DigitalOcean, Linode.
     - **AWS ✅** (unit-tested against a fake S3, IAM, STS and CloudWatch; not yet run against a real account): an IAM user per key under `/tramline/` with a permissions boundary the account's owner makes once; usage listed up to 10,000 objects, then read from CloudWatch's daily metrics. Install admins choose **Where it lives** (self-hosted, or an account and a region) when adding a bucket; `GET /adapter-accounts/:id/storage-regions` lists the regions, and adapters can attach a `note` (e.g. a minimum charge) shown there. The SDK gains `storageConformance`.
     - **Google Cloud ✅** (unit-tested against a fake Cloud Storage, IAM and Monitoring; not yet run against a real project): a service account per key with Storage Object Admin on its one bucket and an HMAC key, no project role; buckets with uniform access and public access prevention enforced. Storage Admin reaches every bucket in the project, so the guide asks for a project used only by Tramline. Usage listed up to 10,000 objects, then read from Cloud Monitoring.
     - **DigitalOcean ✅** (unit-tested against a fake Spaces S3 API and `/v2/spaces/keys`; not yet run against a real account): Spaces buckets made with the account's Full Access Spaces key, a key per service with one `readwrite` grant. The $5-a-month Spaces minimum is shown where a bucket is placed. Spaces has no Block Public Access and no size metrics, so usage lists up to 50,000 objects. The S3 bucket calls (empty, delete, list) moved to `@tramline/adapter-aws/s3` for Spaces and Linode to share.
     - **Linode ✅** (unit-tested against a fake Linode API and S3 API; not yet run against a real account): a limited key per service with `read_write` on its bucket; buckets made, counted and deleted through Linode's API, emptied over S3 with a short-lived limited key. Regions are S3 endpoints (`us-east-1`, `us-iad-10`, …) so the endpoint follows from the region. The $5-a-month minimum is shown where a bucket is placed; buckets are shown as unencrypted.
  3. **Providers with shared keys ✅:** Lightsail and Hetzner, labelled as sharing one key.
     - **Lightsail ✅** (unit-tested against a fake Lightsail bucket API and S3 API; not yet run against a real account): `keyScope: 'bucket'`, one key per bucket (Lightsail's limit is two) shared by the services that use it. Each service keeps its own key row, holding a copy of the shared key; the provider key is issued once, named after the bucket, and revoked only when the last row using it is. Buckets on the region's cheapest plan ($1/month for 5 GB), private with public overrides off, tagged `tramline=bucket`; emptied over S3 with a key made for it; usage from Lightsail's daily metrics. The dialog and the **Bucket** tab say when a key is shared. Conformance accepts an account-wide key being the same each time.
     - **Hetzner ✅** (unit-tested against the fake S3; not yet run against a real project): `keyScope: 'account'`. The Hetzner account gains optional write-only **S3 access key** and **S3 secret key** fields, for a project used only by Tramline; `issueKey` returns that key without a provider call and `revokeKey` is a no-op. The bucket jobs re-check it each run, so a key pasted in later replaces the copies services hold. Buckets in `fsn1`, `nbg1` or `hel1` at `https://<location>.your-objectstorage.com`, made private, emptied and deleted over S3; usage lists up to 50,000 objects. The €6.49-a-month base price is shown where a bucket is placed; buckets are shown as unencrypted (Hetzner offers only SSE-C).
  4. **The bucket panel ✅:** size, object count, and cost from a storage price table (Phase 8's engine gains $/GB-month and egress); an object browser (relayed through the agent for self-hosted buckets); a canvas bucket as the backup target, with a warning when it's on the same node as the volume it backs up. Phase 4b's encryption and presigned URLs stay as they are.
     - **Usage and cost ✅:** the storage capability gains `prices(region)`: each adapter's own table of $/unit-month stored, $/unit out, and a flat charge per bucket (Lightsail's plan) or per account (DigitalOcean, Linode, Hetzner), with its source and the day it was checked; a region missing from a table is priced at the provider's usual rate and marked as an estimate. The bucket jobs keep a bucket's prices, asked for once a day. The **Bucket** tab shows about what it costs a month for what it holds (an account's flat charge split evenly between Tramline's buckets there, storage past what it includes split by size); traffic out is priced but not counted. Provider buckets join the environment's costs and spend. Self-hosted buckets cost their Garage container's part of the node, as before. `get_bucket` in the MCP returns the cost too.
     - **Object browser ✅:** an **Objects** tab: a folder at a time, with pages, download, upload (8 MiB) and delete, for any member of the organization (deleting objects needs the `deploy` scope from a token). It uses a key of Tramline's own to the bucket (`serviceId` `browser`), made by the bucket jobs like a service's and revoked a day after it was last used. The control plane signs S3 requests itself (SigV4, now with binary payloads and presigned URLs in `@tramline/adapter-aws/sigv4`). Provider buckets are called directly, and downloads redirect to a five-minute presigned URL. A self-hosted bucket's requests ride in its node's desired state (`bucketRequests`, agent feature `bucket-relay`); the agent sends each from a relay container of its own image on the environment's network, only to a Garage container it runs, and posts the response back, so the control plane never connects to a node.
     - **Backup target ✅:** an organization's backup storage can be a canvas bucket (`backup_storage.bucket_id`), reached with a key of Tramline's own (`serviceId` `backups`, kept while it's the target). Deleting the bucket, its environment or its project is refused while backups go there. Provider buckets work as any S3 bucket does: nodes get presigned URLs for the provider's endpoint. A self-hosted bucket's URLs are signed for its private name, and its jobs carry `via` (network, container, port). The agent moves the backup through its relay container on that network (`relay-transfer`, streamed in and out), to Garage on the same node or to the mesh link to it on another. Nodes with the organization's volumes join that network, so the mesh plans the link. The control plane's own test writes and deletions go through the object browser's relay. A volume backed up to a Garage on its own node shows a warning.
  5. **Templates with buckets:** starting with Supabase Storage.
- **Exit:** a bucket is added to the canvas on AWS, Google Cloud and Hetzner, and a self-hosted one on Proxmox. A service referencing it writes and reads an object with the variables it was given; where keys are per service, its key can't reach another bucket. Backups run to it, and deleting it with objects in it asks first.

### Phase 9: Production readiness and ecosystem

- **PR preview environments ✅:** with previews on for a project, a pull request into a branch its base environment deploys gets `pr-<number>`, a copy of that environment (like **Duplicate an environment**: variables copied, databases with new credentials and empty, new generated domains) whose services build the PR's branch with deploy on push, so pushes to it redeploy it. Closing the pull request deletes it.
  - **Who it acts as:** previews deploy as whoever turned them on (a signed-in person; tokens can't), and stop if they leave the organization.
  - **Safety:** pull requests from forks never get a preview, since a preview runs the PR's code with the base's variables. A project runs at most 5 previews by default (up to 20).
  - **GitHub:** the app asks for **Pull requests: read** and the `pull_request` event. Apps made before previews need both added in their settings on GitHub.
  - **Later:** a comment on the pull request with the preview's URLs, and GitHub deployment statuses.
- **Quieter when idle ✅:** measured with 20 services on one node.
  - **History:** the control plane keeps the newest 50 deployments of each service in each environment, and any that stopped in the last 30 days (their metrics go with them). It never removes one that's live, still has a container, is being moved from, or is the last that ran. Of each cron deployment's runs, it keeps the newest 100 scheduled ones and 100 started by hand.
  - **Reports:** an agent reports every 2 seconds, mostly to say the same again. Only what differs is written, with a sign of life every 5 seconds: about 60 MB of database writes a day per node, down from 1.4 GB. A report that changes nothing leaves reconciling to the control plane's own 2-second timer.
  - **Docker:** the agent makes about 4 calls a second, down from 33. It inspects a container again when Docker's list shows a change (a restart shows as an uptime in seconds) or a minute has passed. A container that has passed its health check is checked every 30 seconds after that, since only its deployment waits on it.
- `tram` CLI (`login`, `link`, `up`, `logs`, `vars`, `run`) on the Phase 5 tokens, RBAC roles, notifications.
- Config-as-code (`tramline.json`), project templates (export/import), Litestream backups for the control plane, and a one-line installer (compose).
- Docs site, contribution guide, security review (agent token rotation, rate limits, CSRF, least-privilege IAM docs per cloud).

---

## Verification strategy (all phases)

- **Coverage gates in CI** (GitHub Actions): Vitest v8 coverage for `packages/*` and the server domain, with thresholds that only ratchet up; the report is uploaded as an artifact. The Playwright report is uploaded when e2e fails.
- **Unit (Vitest, server project)**: domain services, variable resolution and cycle detection, encryption, the reconciler and scheduler against a **fake agent/driver** (pure desired→actual diffing), and placement scoring.
- **Component (Vitest browser)**: canvas nodes, context menu, variables editor.
- **Integration**: agent against real Docker (CI job with the Docker socket), and the full deploy of `traefik/whoami` asserting an HTTP 200.
- **E2E (Playwright)**: each phase's exit scenario above becomes a test.
- `pnpm check`, `pnpm lint` and `pnpm test` stay green in CI on every PR.

## Open decisions

- **License**: AGPL-3.0 (stops closed SaaS forks) or Apache-2.0/MIT (maximum adoption).
- **Base domain** for generated URLs on your own install (wildcard DNS record).
