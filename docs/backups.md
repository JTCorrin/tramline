# Backups

Tramline backs up a service's volume to an S3-compatible bucket. Backups are compressed and encrypted on the node before they leave it, so whoever runs the bucket can't read them.

**Nothing is backed up until you choose where backups go.**

## 1. Choose where they go

An organization owner or admin does this once, under **Settings → Backups**:

- **Set up by hand:** any S3-compatible bucket, such as AWS S3, Cloudflare R2, Backblaze B2 or MinIO. Enter its endpoint, name, region and keys, click **Save**, then **Test connection**.
- **On a canvas:** one of your own [bucket services](buckets.md). Tramline makes a key of its own to it, and won't delete the bucket while backups go there.

**Keep backups on another machine.** A self-hosted bucket on the same node as a volume is lost along with it. Tramline warns you when that's the case.

## 2. Set a schedule

Open the service's **Backups** tab. Choose daily, weekly or off, and how many scheduled backups to keep (up to 90). **Back up now** makes one straight away, and those you make by hand aren't deleted by the schedule.

| Service                     | What a backup holds                                         |
| --------------------------- | ----------------------------------------------------------- |
| PostgreSQL, MySQL, MongoDB  | A dump made by the database's own tool, taken while it runs |
| Anything else with a volume | An archive of the volume's files                            |

An archive is a copy of files that may be changing. If an app keeps its own database in its volume, check that it can be restored from one.

A backup, a drill or a restore that takes over 2 hours is stopped, and shown as failed.

## 3. Check they work

**Verify** on a backup runs a restore drill: it restores the backup somewhere temporary, checks it, and throws the copy away. Your running service isn't touched. The newest backup of each scheduled volume gets a drill every week by itself.

## Restore one

Click **Restore** on a backup and confirm.

- **A database:** its contents are replaced, and connected apps are disconnected.
- **A volume:** the service stops while its files are replaced, then starts again.

**Anything written since the backup is lost.** If you might want it, click **Back up now** first. A restore changes nothing unless the whole backup arrives intact.

## What isn't backed up

- **Tramline's own database,** which holds your projects, settings and encrypted secrets. Set `TRAMLINE_BACKUP_S3_*` to back it up too, and read [Recover Tramline](recovery.md) before you need it.
- **`TRAMLINE_SECRET_KEY`.** Every backup is encrypted with it. Keep a copy somewhere other than the server: without it, no backup can be read.
- **Buckets on your canvas,** unless their provider keeps copies.
