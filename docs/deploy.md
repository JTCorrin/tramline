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

## 2. Forgejo Actions setup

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

| Name                    | Type     | Default               | Description                                                                                                   |
| ----------------------- | -------- | --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `DEPLOY_PORT`           | Variable | `22`                  | SSH port on the Proxmox VM                                                                                    |
| `DEPLOY_DIR`            | Variable | `/opt/tramline`       | Directory containing `.env` and `docker-compose.yml`                                                          |
| `DEPLOY_REGISTRY`       | Variable | _(SSH stream)_        | Optional registry prefix (e.g. `forge.example.com/<owner>`) to push/pull instead of streaming images over SSH |
| `DEPLOY_REGISTRY_USER`  | Secret   | `${{ github.actor }}` | Registry username when `DEPLOY_REGISTRY` is set                                                               |
| `DEPLOY_REGISTRY_TOKEN` | Secret   | `${{ github.token }}` | Registry token when `DEPLOY_REGISTRY` is set                                                                  |

### Pushing to both GitHub and Forgejo

Add Forgejo as a second remote (or mirror from GitHub in Forgejo):

```sh
git remote add forge https://forge.example.com/<owner>/tramline.git
git push origin main && git push forge main
```

## 3. Releases

Images are published to the GitHub Container Registry for `linux/amd64` and `linux/arm64`, with signed SLSA provenance:

| Tag                                   | What it is                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `ghcr.io/jtcorrin/tramline:latest`    | The latest release. `docker-compose.yml` and the agents on every node run `latest` |
| `ghcr.io/jtcorrin/tramline:<version>` | A release, e.g. `0.2.0` or `0.3.0-rc.1`                                            |
| `ghcr.io/jtcorrin/tramline:main`      | The latest commit on `main`, built on every push                                   |
| `ghcr.io/jtcorrin/tramline:<sha>`     | Any of those commits                                                               |

The node agent's image, `ghcr.io/jtcorrin/tramline-agent`, has the same tags.

**Cutting a release:** in the repository's **Actions** tab, open **Release**, click **Run workflow** on `main` and enter a version such as `0.2.0`. The workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)):

1. checks the version is new, and that CI passed on `main`'s latest commit (if it didn't, fix or re-run it first);
2. builds both images from that commit, tagged with the version and, unless it's a pre-release (`0.3.0-rc.1`), `latest`;
3. tags the commit `v0.2.0` and publishes the GitHub Release, with notes listing the pull requests merged since the last one. Attached are `docker-compose.yml` and `tramline-release.json`, which pins both images by digest.

A pre-release moves nothing: `latest` stays where it was, and installs aren't offered it.
