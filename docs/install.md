# Install Tramline

Tramline runs as two containers with Docker Compose: the control plane (the dashboard and API), and the agent of its built-in `local` node, which runs your services on the same machine. Both come from Tramline's [GitHub releases](https://github.com/JTCorrin/tramline/releases).

Prefer to have it done for you? Point an AI agent at [the agent install guide](agent-install.md).

## Before you start

- **A Linux machine** (amd64 or arm64) with [Docker Engine](https://docs.docker.com/engine/install/) and the Compose plugin.
- **Free ports:** 3000 for the dashboard and 80 for your services. Both can be changed: set `TRAMLINE_PORT` and `TRAMLINE_INGRESS_PORT` in `.env`. With a [domain for your services](#a-domain-for-your-services), 443 too.
- **On Ubuntu 23.10 or later,** allow what builds and image scans need. They run without root, in a user namespace of their own, which these versions block. Without it, images deploy but builds from source fail:

  ```sh
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  echo 'kernel.apparmor_restrict_unprivileged_userns = 0' | sudo tee /etc/sysctl.d/60-tramline-builds.conf
  ```

  This lifts one of Ubuntu's protections for the whole machine, as on Debian and most other distributions. Machines you add as [nodes](nodes.md) get it from their installer.

## Install

```sh
sudo install -d -m 750 -o "$USER" /opt/tramline && cd /opt/tramline
curl -fsSLO https://github.com/JTCorrin/tramline/releases/latest/download/docker-compose.yml
# a new secret, made here and never printed, and where you'll reach Tramline
(umask 077; printf 'TRAMLINE_SECRET_KEY=%s\nTRAMLINE_URL=http://<this machine>:3000\n' "$(openssl rand -base64 32)" > .env)
# pull first: the file can also build the images from source, which needs the repository
docker compose pull && docker compose up -d
```

Replace `<this machine>` with the address you'll open it at, such as `192.168.1.20`.

**Keep a copy of `.env` somewhere safe.** `TRAMLINE_SECRET_KEY` encrypts every secret Tramline stores. Without it, neither the database nor a backup of it can be read. [Set up recovery](recovery.md#prepare-now) before you rely on this install. Never run the `printf` line again on an install that has data: it makes a new key.

## Claim it

1. Open the address, create an account, and name your organization.
2. Open **Nodes** from the account menu (top right), and paste the setup token, which is only on this machine:

   ```sh
   cd /opt/tramline && docker compose exec web cat /data/setup-token
   ```

You're now the install admin: the one who adds machines and updates Tramline. From then on, other people need an invite link from your organization to sign up.

## On a server with a public address

`http://<this machine>:3000` is fine on your own network, or over a VPN such as Tailscale. On a server with a public address, your password, sessions and services' secrets would cross the internet unencrypted. Choose one:

- **Keep it private** (simplest): add `TRAMLINE_BIND=127.0.0.1` to `.env` and set `TRAMLINE_URL=http://localhost:3000`. Then reach it from your computer over SSH, at `http://localhost:3000`, while this runs:

  ```sh
  ssh -L 3000:localhost:3000 <you>@<the server>
  ```

- **Give it HTTPS:** put a reverse proxy with a certificate in front of port 3000, and set `TRAMLINE_URL` to the `https://` address. If the proxy is on the same machine, it needs ports 80 and 443, which Tramline's own ingress uses for your services: move the ingress with `TRAMLINE_INGRESS_PORT`, and don't set `TRAMLINE_BASE_DOMAIN`.

The **Public Access Tunnel** on **Nodes** doesn't do this. It carries only what your nodes need and the services you publish, never the dashboard.

Until the address is private or HTTPS, Tramline logs a warning when it starts, and won't create join commands that send nodes there over plain HTTP. `TRAMLINE_INSECURE_HTTP=true` allows those anyway.

## A domain for your services

Out of the box, a service's generated domain is `<service>-<id>.localhost`, which only works on the machine Tramline runs on. To reach services from anywhere else:

- **[Publish them through a Cloudflare tunnel](networking.md#publish-a-domain-of-your-own):** no open ports, and it works at home.
- **Or give Tramline a wildcard domain:** point `*.apps.example.com` at the machine, open ports 80 and 443, and set `TRAMLINE_BASE_DOMAIN=apps.example.com`. Each service gets an HTTPS address under it.

## Next

- [Start from a template](templates.md), or right-click the canvas to add a service.
- [Connect an AI agent](agents.md).
- [Add more machines](nodes.md). To keep services off this one, cordon `local` on **Nodes**.
- [All settings](configuration.md). After changing `.env`, run `docker compose up -d` in `/opt/tramline`.
