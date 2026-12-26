# Update Tramline

Tramline updates itself from its [GitHub releases](https://github.com/JTCorrin/tramline/releases). Twice a day it asks GitHub for the latest one. When there's a newer release than it runs, install admins see it on **Nodes**: click the **Tramline Control Plane** node, and the bar at the top says **0.2.0 is available**, with a link to what's new. Click **Update**.

- **What happens:** the agent next to Tramline (the `local` node, which Docker Compose runs beside it) pulls the release's images, pinned by digest. It stops Tramline, copies its database aside (to `backups/before-<version>-<time>/` in its data volume), and starts the new version in its place with the same settings. Then it updates itself to the release's agent.
- **How long:** Tramline can't be reached for a minute or two while it restarts; deployments keep running. The page reloads on the new version once it answers.
- **If it goes wrong:** if the new version isn't healthy within 5 minutes, the agent puts the database copy back and starts the old version again. The bar says what the new version logged.
- **What it needs:** Tramline running a release (a build of main, or `pnpm dev`, isn't offered one), in Docker Compose with its agent, as `docker-compose.yml` sets it up. Leave `TRAMLINE_IMAGE` and `TRAMLINE_AGENT_IMAGE` unset, so `docker compose up` later runs the same release.
- **Checks:** `TRAMLINE_UPDATES` names the repository releases come from (default `JTCorrin/tramline`), or `off` stops the checks. The agent only takes images from the same owner as its own, so to follow a fork, first run the fork's images in `docker-compose.yml`. The checks are the only requests Tramline makes to GitHub unprompted, and say nothing but its version.

## Update by hand

In `/opt/tramline`:

```sh
docker compose pull && docker compose up -d
```

Node agents update themselves too: see [Look after a node](node-maintenance.md#update-its-agent).

## Moving from the old Forgejo deploy

Installs deployed by the old Forgejo workflow (`.forgejo/workflows/deploy.yml`, now removed) run images built on Forgejo's runners, pinned when each deploy ran `docker compose up`. To move one onto releases, once:

1. Cut a release that includes what the install runs ([how](releasing.md)): **Actions → Release → Run workflow**.
2. On the VM, in the deploy directory (`/opt/tramline` unless `DEPLOY_DIR` said otherwise), fetch the release's `docker-compose.yml` over the one the deploy copied there:
   ```sh
   cd /opt/tramline
   curl -fsSLO https://github.com/JTCorrin/tramline/releases/latest/download/docker-compose.yml
   ```
3. Comment out `TRAMLINE_IMAGE` and `TRAMLINE_AGENT_IMAGE` in `.env` if it sets them (Forgejo installs often set them to `tramline:latest`, an image only the deploy built, which no registry has), then start the release:
   ```sh
   cp .env .env.before-releases
   sed -i -E 's/^(TRAMLINE_(AGENT_)?IMAGE=)/# \1/' .env
   docker compose pull && docker compose up -d
   ```
   Compose recreates both containers on the release's images. The data volume, and with it the database and the `local` node's identity, is the same one: it's named after the directory.
4. On **Nodes**, the Tramline Control Plane node now shows the release's version. From here, updates come from there.
5. Tidy up: the Forgejo repository's deploy secrets and `MIRROR_TOKEN`, the deploy user's SSH key on the VM (`~deploy/.ssh/authorized_keys`) if nothing else uses it, and the old images (`docker image prune -a` removes any no container uses).
