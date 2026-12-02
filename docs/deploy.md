# Deploying Tramline with Docker & Forgejo Actions

Tramline's control plane builds into a standalone Alpine container via [`apps/web/Dockerfile`](../apps/web/Dockerfile) and runs with [`docker-compose.yml`](../docker-compose.yml).

## 1. One-time Proxmox VM setup

The VM needs Docker Engine with the Compose plugin, and a user for deploys that's in the `docker` group and accepts your deploy key:

```sh
sudo useradd --create-home --groups docker deploy
sudo install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
echo '<deploy public key>' | sudo tee /home/deploy/.ssh/authorized_keys
sudo install -d -m 750 -o deploy -g deploy /opt/tramline
```

That's all. The first deploy writes `/opt/tramline/.env` itself, with a new `TRAMLINE_SECRET_KEY` (made on the VM and never printed) and `TRAMLINE_URL=http://<DEPLOY_HOST>:3000`. Edit `TRAMLINE_URL` there if you reach Tramline at another address. Other settings from [`apps/web/.env.example`](../apps/web/.env.example) go in the same file.

The stack runs Tramline and the agent of its built-in `local` node, so a fresh install can deploy services and run the Cloudflare tunnel's connector on this VM straight away. To keep services off it, cordon `local` on the Nodes page.

**Claiming the install:** until someone does, each deploy's log ends with a notice holding the setup token: sign up, open **Nodes**, and paste it. Only people who can see the repository's Actions can read it.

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
