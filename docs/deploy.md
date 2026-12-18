# Running Tramline with Docker Compose

Tramline's control plane runs as a container with [`docker-compose.yml`](../docker-compose.yml), next to the agent of its built-in `local` node. Both images come from Tramline's [GitHub releases](https://github.com/JTCorrin/tramline/releases), and Tramline updates itself to new ones.

## 1. Install

On a machine with Docker Engine and the Compose plugin:

```sh
sudo install -d -m 750 -o "$USER" /opt/tramline && cd /opt/tramline
curl -fsSLO https://github.com/JTCorrin/tramline/releases/latest/download/docker-compose.yml
# a new secret, made here and never printed, and where you'll reach Tramline
umask 077
printf 'TRAMLINE_SECRET_KEY=%s\nTRAMLINE_URL=http://<this machine>:3000\n' "$(openssl rand -base64 32)" > .env
# pull first: the file can also build the images from source, which needs the repository
docker compose pull && docker compose up -d
```

**Plain HTTP is for private networks.** `http://<this machine>:3000` is fine when the machine is on your LAN, or behind a VPN such as Tailscale. On a machine with a public address, your password, sessions, node tokens and services' secrets would cross the internet unencrypted. Give it HTTPS instead: a reverse proxy with a certificate in front of port 3000, or a Cloudflare tunnel (**Settings → Public access**). Set `TRAMLINE_URL` to the `https://` address. Until then, Tramline logs a warning when it starts, and won't create join commands that send nodes there over plain HTTP. `TRAMLINE_INSECURE_HTTP=true` allows those anyway.

Other settings from [`apps/web/.env.example`](../apps/web/.env.example) go in the same `.env`. Leave `TRAMLINE_IMAGE` and `TRAMLINE_AGENT_IMAGE` unset: the stack then runs the latest release, and stays on whichever one Tramline updates itself to.

The stack runs Tramline and the agent of its `local` node, so a fresh install can deploy services and run the Cloudflare tunnel's connector on this machine straight away. To keep services off it, cordon `local` on the Nodes page.

**Claiming the install:** sign up, open **Nodes**, and paste the setup token, which is only on this machine:

```sh
docker compose exec web cat /data/setup-token
```

## 2. Updating

When there's a newer release, install admins see it on **Nodes**, on the **Tramline Control Plane** node, with an **Update** button. The agent next to Tramline pulls the release, copies the database aside, swaps the container, and goes back to the old version and that copy if the new one isn't healthy. See [Update Tramline](../README.md#update-tramline).

To update by hand instead, in `/opt/tramline`:

```sh
docker compose pull && docker compose up -d
```

## 3. Moving from the Forgejo deploy

Installs deployed by the old Forgejo workflow (`.forgejo/workflows/deploy.yml`, now removed) run images built on Forgejo's runners, pinned when each deploy ran `docker compose up`. To move one onto releases, once:

1. Cut a release that includes what the install runs (see below): **Actions → Release → Run workflow**.
2. On the VM, in the deploy directory (`/opt/tramline` unless `DEPLOY_DIR` said otherwise), fetch the release's `docker-compose.yml` over the one the deploy copied there:
   ```sh
   cd /opt/tramline
   curl -fsSLO https://github.com/JTCorrin/tramline/releases/latest/download/docker-compose.yml
   ```
3. Check `.env` doesn't set `TRAMLINE_IMAGE` or `TRAMLINE_AGENT_IMAGE` (the deploy only ever set them for its own run), then start the release:
   ```sh
   docker compose pull && docker compose up -d
   ```
   Compose recreates both containers on the release's images. The data volume, and with it the database and the `local` node's identity, is the same one: it's named after the directory.
4. On **Nodes**, the Tramline Control Plane node now shows the release's version. From here, updates come from there.
5. Tidy up: the Forgejo repository's deploy secrets and `MIRROR_TOKEN`, the deploy user's SSH key on the VM (`~deploy/.ssh/authorized_keys`) if nothing else uses it, and the old images (`docker image prune -a` removes any no container uses).

## 4. Releases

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
