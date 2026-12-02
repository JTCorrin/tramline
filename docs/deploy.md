# Deploying Tramline with Docker & Forgejo Actions

Tramline's control plane builds into a standalone Alpine container via [`apps/web/Dockerfile`](../apps/web/Dockerfile) and runs with [`docker-compose.yml`](../docker-compose.yml).

## 1. One-time Proxmox VM setup

On the Proxmox VM where Tramline runs (requires Docker Engine + Docker Compose plugin):

```sh
sudo mkdir -p /opt/tramline
sudo chown "$USER:$USER" /opt/tramline
cd /opt/tramline
```

Create `/opt/tramline/.env` (based on [`apps/web/.env.example`](../apps/web/.env.example)):

```dotenv
# Required: at least 32 characters (`openssl rand -base64 32`)
TRAMLINE_SECRET_KEY=replace-with-random-secret

# Public or LAN URL where you open Tramline (also sets cookie/CSRF protocol)
TRAMLINE_URL=http://<proxmox-vm-ip>:3000

# Optional: address remote Proxmox VMs use to reach Tramline (if different from TRAMLINE_URL)
# TRAMLINE_AGENT_URL=http://<proxmox-vm-ip>:3000

# Optional: host port (defaults to 3000)
# TRAMLINE_PORT=3000

# Optional: also run the built-in `local` Docker node inside this Compose stack.
# Leave unset if you enrolled this machine with install.sh or only use remote Proxmox VMs.
# COMPOSE_PROFILES=local-agent
```

Make sure the SSH user you configure for Forgejo is in the `docker` group (`sudo usermod -aG docker <user>`) and has an authorized key matching your deploy key.

## 2. Forgejo Actions setup (`https://forge.purecambo.org`)

The workflow [`.forgejo/workflows/deploy.yml`](../.forgejo/workflows/deploy.yml) runs on your local `ubuntu-latest` Forgejo runners on every push to `main` (and via manual `workflow_dispatch`):

1. Runs lint, type-check, and unit/server tests.
2. Builds `apps/web/Dockerfile` (and `apps/agent/Dockerfile` whenever `apps/agent/**` or `packages/contracts/**` changes).
3. Transfers the image(s) to your Proxmox VM over SSH (or via a container registry if `DEPLOY_REGISTRY` is set), syncs `docker-compose.yml`, runs `docker compose up -d`, and waits for `GET /api/health` to return `200`.

### Required Forgejo repository secrets

| Secret                   | Description                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `DEPLOY_HOST`            | Hostname or LAN IP of the Proxmox Tramline VM                                       |
| `DEPLOY_USER`            | SSH username on the Proxmox VM (must have Docker access)                            |
| `DEPLOY_SSH_KEY`         | Private SSH key authorized on the Proxmox VM                                        |
| `DEPLOY_SSH_KNOWN_HOSTS` | The VM's host key: `ssh-keyscan -t ed25519 <host>`. The job refuses any other host. |

### Optional Forgejo repository secrets / variables

| Name                    | Type     | Default               | Description                                                                                                      |
| ----------------------- | -------- | --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `DEPLOY_PORT`           | Variable | `22`                  | SSH port on the Proxmox VM                                                                                       |
| `DEPLOY_DIR`            | Variable | `/opt/tramline`       | Directory containing `.env` and `docker-compose.yml`                                                             |
| `DEPLOY_REGISTRY`       | Variable | _(SSH stream)_        | Optional registry prefix (e.g. `forge.purecambo.org/jtcorrin`) to push/pull instead of streaming images over SSH |
| `DEPLOY_REGISTRY_USER`  | Secret   | `${{ github.actor }}` | Registry username when `DEPLOY_REGISTRY` is set                                                                  |
| `DEPLOY_REGISTRY_TOKEN` | Secret   | `${{ github.token }}` | Registry token when `DEPLOY_REGISTRY` is set                                                                     |

### Pushing to both GitHub and Forgejo

Add Forgejo as a second remote (or mirror from GitHub in Forgejo):

```sh
git remote add forge https://forge.purecambo.org/<owner>/tramline.git
git push origin main && git push forge main
```

## 3. GitHub Container Registry (RC & releases)

On GitHub, [`.github/workflows/web-image.yml`](../.github/workflows/web-image.yml) builds and publishes multi-arch (`linux/amd64`, `linux/arm64`) images with signed SLSA provenance to `ghcr.io/jtcorrin/tramline:latest`, `:<sha>`, and `:<tag>` on `v*` tags (such as `v0.1.0-rc.1`).
