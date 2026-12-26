# Machines

Tramline calls the machines your services run on **nodes**. A fresh install has one, `local`: the machine Tramline itself runs on. The **Nodes** page, in the account menu (top right), shows them all on a canvas of their own. Only install admins can change them.

## Add machines

Connect a provider, and Tramline creates the machines for you. Each one boots, installs Docker and joins on its own. Removing the node deletes its machine.

| Provider                                    | What you get                                               | Setup takes about |
| ------------------------------------------- | ---------------------------------------------------------- | ----------------- |
| [Proxmox VE](adapters/proxmox.md)           | VMs on your own cluster                                    | 15 minutes        |
| [Google Cloud](adapters/gcp.md)             | Compute Engine VMs                                         | 10 minutes        |
| [Microsoft Azure](adapters/azure.md)        | Azure VMs                                                  | 15 minutes        |
| [Amazon Web Services](adapters/aws.md)      | EC2 instances                                              | 10 minutes        |
| [AWS Lightsail](adapters/lightsail.md)      | Small instances at a fixed monthly price, traffic included | 10 minutes        |
| [Hetzner Cloud](adapters/hetzner.md)        | Cloud servers in Europe, the US and Singapore              | 5 minutes         |
| [DigitalOcean](adapters/digitalocean.md)    | Droplets in the Americas, Europe, Asia and Australia       | 5 minutes         |
| [Vultr](adapters/vultr.md)                  | Small cloud instances in 30-odd regions                    | 5 minutes         |
| [Linode (Akamai Cloud)](adapters/linode.md) | Budget VPSes in the Americas, Europe and Asia-Pacific      | 5 minutes         |
| [Lambda](adapters/lambda.md)                | GPU instances                                              | 10 minutes        |

To be taken through it one step at a time, right-click the Nodes canvas, choose **Guide…** and search for your provider. The [guide](guides.md#on-the-nodes-canvas) stays on the canvas while you work.

On a fresh install, the Nodes canvas starts with just your **Tramline Control Plane** node:

1. Cloud machines need to reach Tramline over the internet, so [give it a public address](public-access.md) first. If Tramline is already reachable on your LAN or has a public `TRAMLINE_AGENT_URL`, you can skip this.
2. Click **+** on the tunnel node (or **+ Add**, or press <kbd>⌘K</kbd>) and choose a provider. Each provider appears as a group holding its pools and machines.
3. Click any node on the canvas to open its inspector (metrics, cordon and drain, mesh, cost, or install admins), or switch to **List** view in the toolbar for a flat overview.

### A machine you already have

Any Linux machine with Docker can join, whether it's a server at home or a VPS from a provider that isn't listed. Choose the manual machine option from the same menu, and run the command it shows on that machine.

## Look after them

- [Restart, resize or update a node, or grow its disk](node-maintenance.md)
- [Move services between nodes](moving-services.md)
- [Grow and shrink automatically with node pools](pools.md)
- [Compare prices, see what services cost, and use spot machines](costs.md)
- [Run on GPUs](gpus.md)
- [Build machines and the image registry](builds.md#build-machines)
