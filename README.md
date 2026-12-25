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

[Get started](#get-started) · [Documentation](docs/README.md) · [Security](SECURITY.md) · [Roadmap](docs/roadmap.md) · [Contributing](CONTRIBUTING.md)

<br>

<img src="docs/images/canvas.png" alt="The Tramline canvas: a Postgres database, a Docker image and a GitHub repo as connected services, with the right-click menu open to add a database" width="100%">

</div>

<br>

Platforms like Railway made deploying feel effortless: a canvas instead of YAML, a database in two clicks, a URL on every push. But your code, your data and your secrets live on someone else's machines, at their prices. Tramline brings that experience home.

- **Deploy anything:** a GitHub repository (no Dockerfile needed) or any Docker image, with live logs, zero-downtime deploys and one-click rollbacks.
- **Everything your app needs:** Postgres, MySQL, Redis, MongoDB, S3-compatible buckets, cron jobs, custom domains and encrypted backups.
- **Whole stacks in one go:** Supabase, n8n, Forgejo, Convex and Uptime Kuma, or a template of your own.
- **Your machines, or rented ones:** a laptop, a homelab, Proxmox, or nine cloud providers, joined in one encrypted network. Node pools grow and shrink with your work.
- **Secure by default:** encrypted secrets, locked-down containers, rootless builds and image scanning. No telemetry.
- **Built for AI agents too:** a built-in MCP server lets Claude, Cursor and others inspect, deploy and debug, within limits you set.

## Get started

> [!WARNING]
> Tramline is **pre-alpha**. Expect rough edges and breaking changes, and please don't run production workloads on it yet.

### Point your agent at this

Paste this into Claude Code, Cursor or any agent that can run commands:

```text
Install Tramline for me. Follow this guide step by step:
https://raw.githubusercontent.com/JTCorrin/tramline/main/docs/agent-install.md
```

It checks the machine, asks before changing anything already on it, installs Tramline, and connects itself so you can say "deploy my app" next. [Read what it will do](docs/agent-install.md).

### Or install it yourself

On a Linux machine with Docker Engine and the Compose plugin:

```sh
sudo install -d -m 750 -o "$USER" /opt/tramline && cd /opt/tramline
curl -fsSLO https://github.com/JTCorrin/tramline/releases/latest/download/docker-compose.yml
(umask 077; printf 'TRAMLINE_SECRET_KEY=%s\nTRAMLINE_URL=http://<this machine>:3000\n' "$(openssl rand -base64 32)" > .env)
docker compose pull && docker compose up -d
```

Replace `<this machine>` with its address on your network, then open that URL and create an account. [The install guide](docs/install.md) covers the rest: claiming the install, Ubuntu's extra setting for builds, and servers with a public address.

## See it

<table>
<tr>
<td width="50%" valign="top"><strong>Watch every deploy live</strong><br><img src="docs/images/deployments.png" alt="Deployment history with live logs and rollback"></td>
<td width="50%" valign="top"><strong>Look inside your database</strong><br><img src="docs/images/data-browser.png" alt="Read-only Postgres data browser showing a customers table"></td>
</tr>
<tr>
<td width="50%" valign="top"><strong>Variables that connect your stack</strong><br><img src="docs/images/variables.png" alt="Service variables with an encrypted value"></td>
<td width="50%" valign="top"><strong>Push to deploy</strong><br><img src="docs/images/source.png" alt="Service settings: GitHub source, deploy on push, builder and watch paths"></td>
</tr>
</table>

## Learn more

| I want to…                          | Read                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| Install, configure or update it     | [Install](docs/install.md) · [Settings](docs/configuration.md) · [Update](docs/updating.md) |
| Deploy my own code                  | [Deploy your code](docs/deploys.md)                                                         |
| Start from a ready-made stack       | [Templates](docs/templates.md)                                                              |
| Put a service on my own domain      | [Networking and domains](docs/networking.md)                                                |
| Add machines, at home or in a cloud | [Machines](docs/nodes.md)                                                                   |
| Let an AI agent use it              | [AI agents and the MCP server](docs/agents.md)                                              |
| Know how it protects my data        | [SECURITY.md](SECURITY.md)                                                                  |

[All the documentation](docs/README.md)

## Contributing

Contributions of every size are welcome, from a typo to a new cloud adapter. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, architecture and tests, and the [roadmap](docs/roadmap.md) says what's next. Found a bug or have an idea? [Open an issue](https://github.com/JTCorrin/tramline/issues). Found a vulnerability? Please report it privately, as [SECURITY.md](SECURITY.md) explains.

## License

Tramline is free software under the [GNU Affero General Public License v3.0](LICENSE). You can use, modify and self-host it freely. If you offer a modified version as a service, you share your changes too.

<div align="center">
<br>
<sub>Built with SvelteKit, Svelte Flow, Docker, BuildKit, Railpack, Caddy and Trivy.</sub>
</div>
