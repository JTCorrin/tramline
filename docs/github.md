# GitHub

## Connect GitHub

Tramline uses a GitHub App of your own, with read-only access to the repositories you choose.

1. Set `TRAMLINE_URL` in [Tramline's settings](configuration.md) to the address you open it at. GitHub sends you back there.
2. An install admin opens **Settings → GitHub** and clicks **Create GitHub App**. Leave the organization empty to create it on your own account.
3. Confirm on GitHub, then click **Install on GitHub** and choose which repositories Tramline can read.

Public repositories work without this: paste the URL when you add a service. Tramline then checks them for new commits every 5 minutes.

## How pushes arrive

If Tramline has a public HTTPS address, GitHub tells it about each push straight away. If not, Tramline checks every minute, so it works at home without opening any ports. **Settings → GitHub** says which one you have.

## Deploy from GitHub Actions

A workflow can deploy without a stored secret. It proves which repository it is with a token GitHub signs, and trades that for a Tramline token that lasts 15 minutes. Tramline needs an address that GitHub's runners can reach.

1. Under **Settings → GitHub Actions**, enter the repository, and optionally the ref or GitHub environment it must run from. Click **Trust repository**.
2. Copy the **Example workflow step** shown there into your workflow. It already has your address and organization filled in.
3. Replace the service and environment IDs with yours. An [AI agent connected to Tramline](agents.md) can look them up for you.

**Limit it to a ref,** such as your main branch. Otherwise any workflow in the repository can deploy, whichever branch it's on.
