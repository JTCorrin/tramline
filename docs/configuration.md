# Settings

Tramline reads its settings from the `.env` next to its `docker-compose.yml` (`/opt/tramline/.env`). After changing it, run `docker compose up -d` there.

## The basics

| Setting                     | What it does                                                                                                                                                                                       |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRAMLINE_SECRET_KEY`       | Required. Signs sessions and encrypts the secrets Tramline stores. At least 32 characters; `openssl rand -base64 32` makes one. Keep a copy: without it, stored secrets and backups can't be read. |
| `TRAMLINE_URL`              | Public URL of this Tramline install, e.g. `https://tramline.example.com`.                                                                                                                          |
| `TRAMLINE_BASE_DOMAIN`      | Wildcard domain for generated service URLs, e.g. apps.example.com (needs a *.apps.example.com DNS record). Defaults to localhost, served over plain HTTP.                                          |
| `TRAMLINE_INGRESS_PORT`     | Host port the ingress proxy listens on for HTTP (default 80).                                                                                                                                      |
| `TRAMLINE_SIGNUP`           | Who can create an account: `invite` (default; an invite link from an organization, or anyone while the install has no admin yet) or `open` (anyone who can reach the sign-up page).                |
| `GITHUB_CLIENT_ID`          | GitHub OAuth app client id. Enables "Continue with GitHub" when set.                                                                                                                               |
| `GITHUB_CLIENT_SECRET`      | GitHub OAuth app client secret.                                                                                                                                                                    |
| `TRAMLINE_GIT_POLL_SECONDS` | How often to check GitHub for new commits when webhooks can’t reach this install (default 60; 0 turns polling off). With webhooks it runs 5× less often as a safety net.                           |

## Machines and updates

| Setting                       | What it does                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRAMLINE_AGENT_URL`          | Where nodes on other machines reach this install, when that isn’t TRAMLINE_URL: e.g. an address that only exposes the agent API. A [tunnel](public-access.md) takes precedence.                                                                                                                                                                         |
| `TRAMLINE_INSECURE_HTTP`      | Let nodes enroll over plain HTTP when TRAMLINE_AGENT_URL (or TRAMLINE_URL) is a public address. Their tokens, and the secrets of the services they run, then cross the network unencrypted. Off unless set to true; private addresses and names like `nas.lan` never need it.                                                                           |
| `TRAMLINE_AGENT_UPDATE_HOURS` | How often to check each node for a newer agent image and update it (default 6). Nodes update one at a time, never while a build or backup runs on them; an agent only restarts when its image changed. 0 turns automatic updates off.                                                                                                                   |
| `TRAMLINE_UPDATES`            | Where to look for new releases of Tramline, as a GitHub owner/repository (default JTCorrin/tramline). Tramline asks GitHub for the latest release twice a day; install admins update to it from the control plane on Nodes. `off` stops the checks.                                                                                                     |
| `TRAMLINE_WEB_PROXIES`        | Proxies in front of Tramline itself (its web app and API) whose X-Forwarded-For says who the client is: addresses or CIDR ranges separated by commas, or `none`. Default: loopback and private ranges (Caddy, a tunnel connector or a load balancer beside Tramline). Anyone else's X-Forwarded-For is ignored, so sign-in rate limits can't be dodged. |

## Alerts and access logs

| Setting                        | What it does                                                                                                                                                                                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRAMLINE_ALERT_WEBHOOK_URL`   | Where to post alerts when they open and resolve, e.g. a Slack or Discord incoming webhook. The JSON body has `text` (Slack) and `content` (Discord), plus the alert itself.                                                                                                     |
| `TRAMLINE_ACCESS_LOG_DAYS`     | How many days of access logs (requests to public domains and connections to TCP proxies) to keep (default 14; 0 keeps none).                                                                                                                                                    |
| `TRAMLINE_ACCESS_LOG_MAX_ROWS` | The most access log entries kept across the install; the oldest go first (default 2000000, roughly 1 GB).                                                                                                                                                                       |
| `TRAMLINE_ANONYMIZE_IPS`       | Store visitors’ addresses without their last part (the last number of an IPv4 address, all but the first 48 bits of an IPv6 one). Their network is looked up first. Off unless set to true.                                                                                     |
| `TRAMLINE_TRUSTED_PROXIES`     | Comma-separated addresses or CIDRs of proxies in front of the ingress (e.g. a load balancer), whose X-Forwarded-For header names the visitor in access logs. The Cloudflare tunnel needs nothing here.                                                                          |
| `TRAMLINE_ASN_DATA_URL`        | Where to download the IP-to-network data that names who each visitor’s address belongs to (default `https://iptoasn.com/data/ip2asn-combined.tsv.gz`, public domain; refreshed weekly). Addresses are looked up locally and never sent anywhere. `off` turns network names off. |

## Backups of Tramline's own database

Encrypted snapshots of Tramline's own database, sent to an S3-compatible bucket. These are separate from your services' backups, which are set up in the app.

| Setting                                | What it does                                                                                                                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRAMLINE_BACKUP_S3_ENDPOINT`          | S3-compatible endpoint for backups of this install’s own database, e.g. `https://s3.eu-west-1.amazonaws.com`. Control-plane backups are off unless the endpoint, bucket and keys are set. |
| `TRAMLINE_BACKUP_S3_REGION`            | Region of the backup bucket (default us-east-1).                                                                                                                                          |
| `TRAMLINE_BACKUP_S3_BUCKET`            | Bucket for control-plane backups.                                                                                                                                                         |
| `TRAMLINE_BACKUP_S3_PREFIX`            | Folder inside the bucket (optional).                                                                                                                                                      |
| `TRAMLINE_BACKUP_S3_ACCESS_KEY_ID`     | Access key for the backup bucket.                                                                                                                                                         |
| `TRAMLINE_BACKUP_S3_SECRET_ACCESS_KEY` | Secret key for the backup bucket.                                                                                                                                                         |
| `TRAMLINE_BACKUP_S3_PATH_STYLE`        | Path-style URLs, as MinIO and most self-hosted stores need (default true).                                                                                                                |
| `TRAMLINE_BACKUP_INTERVAL_MINUTES`     | How often to snapshot this install’s database (default 60; 0 turns it off).                                                                                                               |
| `TRAMLINE_BACKUP_KEEP`                 | Control-plane snapshots kept in the bucket (default 72).                                                                                                                                  |

**Restoring one** needs a copy of Tramline's repository and Node 24 for now, as the release image doesn't include the command. With the same `TRAMLINE_SECRET_KEY` and `TRAMLINE_BACKUP_S3_*` settings, `pnpm --filter @tramline/web restore-control-plane` takes `--list` to show the snapshots, `--check` to test that one can be restored, and `--yes` to restore it to `TRAMLINE_DATABASE_PATH` while Tramline is stopped.

## Docker Compose

| Setting                                  | What it does                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `TRAMLINE_PORT`                          | The port the dashboard is on (default 3000).                                                                      |
| `TRAMLINE_BIND`                          | The address it listens on (default 0.0.0.0, every network). `127.0.0.1` keeps it to the machine itself.           |
| `TRAMLINE_IMAGE`, `TRAMLINE_AGENT_IMAGE` | Leave these unset. The stack then runs the latest release, and stays on whichever one Tramline updates itself to. |
