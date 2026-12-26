# Recover Tramline

What to do if the server running Tramline is lost, or its database is damaged. This brings back Tramline itself: your projects, settings, variables and accounts. Your services' own data comes back from [their backups](backups.md).

## Prepare now

You can only recover if you have both of these before anything goes wrong:

1. **Backups of Tramline's database.** Set `TRAMLINE_BACKUP_S3_*` in [Tramline's settings](configuration.md#backups-of-tramlines-own-database). Use a bucket that isn't on the same server. **Settings → Backups** then shows the last snapshot, and the last test that it can be restored.
2. **A copy of `/opt/tramline/.env`,** somewhere other than the server. Snapshots are encrypted with its `TRAMLINE_SECRET_KEY`, so without it they can't be read.

Check a snapshot whenever you like. This changes nothing, and Tramline can keep running:

```sh
cd /opt/tramline && docker compose run --rm web restore --check
```

## Restore on the same server

```sh
cd /opt/tramline
docker compose stop web agent
docker compose run --rm web restore --yes
docker compose up -d
```

This restores the newest snapshot and keeps the old database next to it. It refuses if Tramline is still running. **Changes made since that snapshot are lost,** which is up to an hour's worth unless you changed how often they're made.

To choose an older one, find it with `restore --list` and add `--snapshot <name>`.

## Move to a new server

1. Install Docker, and [prepare the machine](install.md#before-you-start).
2. Create `/opt/tramline`, download `docker-compose.yml` into it, and put your saved `.env` there. **Don't generate a new secret key.** If the address has changed, update `TRAMLINE_URL`.

   ```sh
   sudo install -d -m 750 -o "$USER" /opt/tramline && cd /opt/tramline
   curl -fsSLO https://github.com/JTCorrin/tramline/releases/latest/download/docker-compose.yml
   ```

3. Restore before starting Tramline for the first time:

   ```sh
   docker compose pull
   docker compose run --rm web restore --yes
   docker compose up -d
   ```

4. Sign in as before. Your other nodes reconnect by themselves if Tramline is at the same address as it was.
5. Services that ran on the lost server start again, but their volumes are empty. Open each one's **Backups** tab and [restore](backups.md#restore-one) the newest backup **from before the server was lost**. Any made since then hold the empty volume.

Run the same version of Tramline as before, or a newer one. An older version can't read a newer database.
