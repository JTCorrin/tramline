# Service settings

These are on a service's **Settings** tab. Changes are staged until you deploy, and each environment has its own.

## Run it

| Setting                  | What it does                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| **Start command**        | Runs instead of the image's own command.                                                                                |
| **Pre-deploy command**   | Runs once before each deploy, for database migrations and the like. [More](builds.md#run-something-before-each-deploy). |
| **Replicas**             | How many copies run at once. A service with a volume runs one.                                                          |
| **Restart policy**       | Whether it's started again after it stops: on failure, always, or never.                                                |
| **Healthcheck path**     | A path such as `/health`. A new deployment only gets traffic once this returns 200.                                     |
| **Read-only filesystem** | Only `/tmp`, and a volume if it has one, can be written to.                                                             |

**Set a healthcheck path on anything public.** Without one, Tramline can't tell whether a new version works before sending visitors to it.

## Memory and CPU

- **Memory limit:** the container is killed if it goes over. Unset means no limit.
- **Memory request** and **CPU request:** reserved on the node for each replica, so a node is never promised to more than it can hold. The memory request defaults to the limit.
- **GPUs:** [Run on GPUs](gpus.md).

Requests are also what [a service's cost](costs.md#what-services-cost) is worked out from.

## Where it runs

**Run on** pins a service to one node, or lets Tramline choose. A service with a volume always runs where its data is. **Spot machines** lets it use [cheaper machines that can be taken back](costs.md#spot-machines).

## Volumes

A volume keeps files between deploys. Set its **Mount path**, such as `/data`. Anything written elsewhere is lost when the service is deployed again.

- A service has at most one volume, and its data stays on one node.
- When you deploy, the old version stops before the new one starts, so there's a short gap.
- [Back it up](backups.md).

## Run on a schedule

Set **Cron schedule** to run a service at set times instead of all the time. It takes five fields (minute, hour, day of month, month, day of week) **in UTC**, or a shortcut such as `@hourly` or `@daily`.

| Schedule       | Runs                   |
| -------------- | ---------------------- |
| `*/15 * * * *` | Every 15 minutes       |
| `0 3 * * *`    | Every day at 03:00 UTC |
| `0 9 * * 1-5`  | Weekdays at 09:00 UTC  |

Runs never overlap: if one is still going when the next is due, the next is skipped. The service lists its latest runs, and you can start one by hand. Tramline remembers the last 100 of each kind.

## Image scanning

Tramline scans each image for known vulnerabilities before it runs. **Vulnerability scan**, under **Build**, says what to do with what it finds: show it and deploy anyway (the default), block images with critical vulnerabilities that have a fix, or don't scan.
