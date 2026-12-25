# Look after a node

## Grow a disk

Each node's inspector on **Nodes** shows how full its disk is; Tramline warns when one passes 90%. Its agent keeps the build cache to a tenth of the disk (less once it's 85% full) and removes images nothing has used for a day, but images, builds and volumes still need room.

On a machine Tramline created on GCP, click **Resize** beside the disk, choose a size and confirm: the provider grows the disk, and the machine restarts so Ubuntu can use the room, so its services are down for a minute or two. Disks only grow. Elsewhere, grow the disk with your provider and restart the machine. New cloud machines get 40 GB unless you change **Disk size (GB)** on the compute account; templates say about how much disk their images take.

## Restart the machine

A node that runs out of memory or hangs goes **offline**, and its services stop answering. On a machine Tramline created, click the node on **Nodes** to open its inspector: an offline node offers **Restart machine** at the top, and any node has **Restart** beside **Drain**. The provider restarts it the way a reset button would, without waiting for a hung OS to shut down, and a stopped machine is started instead. The node shows **Restarting** until its agent connects again, usually within a minute or two; its services then come back by themselves. If it isn't back within 15 minutes, the inspector says so.

- **Where:** AWS, AWS Lightsail, Azure, DigitalOcean, Google Cloud, Hetzner, Lambda, Linode, Proxmox and Vultr. On a machine you enrolled yourself, restart it where it runs.
- **Its address:** a machine that was stopped and started may come back with a new public IP (on Google Cloud with an ephemeral IP, on AWS without an Elastic IP). Tramline asks the provider each time a node's agent starts, and the mesh follows the new address. A mesh endpoint you set under the node's **Settings** stays as you set it.
- **Permissions:** the AWS and Lightsail guides' policies include the restart actions; a key made from an older version of them needs `ec2:RebootInstances` and `ec2:StartInstances` (AWS), or `lightsail:RebootInstance` and `lightsail:StartInstance` (Lightsail), on instances tagged `tramline=node`.

## Change its size

A node that keeps running out of memory may need a bigger machine. On a machine Tramline created, click the node on **Nodes** and click **Change size**. The dialog lists the sizes of the machine's region with their monthly prices. Sizes it can't move to are greyed out, with the reason. Pick one and click **Change size**. The provider stops the machine, changes its size and starts it again, so its services are down for a few minutes and then come back by themselves. The node shows **Changing size** until its agent connects again, and from then on its price is the new size's.

| Provider     | What changes                                                       | Smaller sizes                | Public IP                  |
| ------------ | ------------------------------------------------------------------ | ---------------------------- | -------------------------- |
| Google Cloud | machine type                                                       | yes                          | may change (ephemeral IP)  |
| AWS          | instance type                                                      | yes                          | may change (no Elastic IP) |
| Hetzner      | server type; the disk stays as it is                               | yes, if the disk fits        | stays                      |
| DigitalOcean | CPU and memory; the disk stays as it is                            | yes, if the disk fits        | stays                      |
| Linode       | plan; the disks stay, and Linode moves the machine to another host | yes, if the disks fit        | stays                      |
| Vultr        | plan, disk included                                                | no: Vultr only upgrades      | stays                      |
| Proxmox      | cores and memory                                                   | yes, up to what its host has | stays                      |

- **Where you can't:** AWS Lightsail, Azure and Lambda machines, spot machines, GPU machines and a pool's machines keep their size. Add a node of the size you want, move the services to it (pin them, or drain the old node), then remove the old node. A pool's sizes are changed on the pool.
- **Its address:** when the public IP changes, Tramline points the mesh at the new one as the agent reconnects. Update any DNS records that point at the machine yourself.
- **Permissions:** AWS needs `ec2:StopInstances`, `ec2:StartInstances` and `ec2:ModifyInstanceAttribute` on instances tagged `tramline=node`; the AWS guide's policy has them.

## Update its agent

Agents keep themselves up to date with the latest release. Every 6 hours Tramline asks each node's agent to pull its image (`tramline-agent:latest`, which moves with each release) again, and the agent restarts only if there's a newer one. Deployments keep running; the mesh and TCP proxies on the node restart with it, which takes a few seconds. Nodes update one at a time, and never while a build or backup runs on them. If a node goes offline within an hour of updating, the others wait, so a broken image doesn't reach every node.

To update a node now, click it on **Nodes** to open its inspector and click **Update agent**. Set `TRAMLINE_AGENT_UPDATE_HOURS` to check more or less often, or to `0` to update only from that button.

Agents installed before November 2026 can't update themselves yet. Run this once on the machine, and the button works from then on:

```sh
curl -fsSL <your Tramline URL>/install.sh | sudo sh -s -- --update
```
