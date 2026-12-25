# Costs and spot machines

## Compare where to run something

On **Nodes**, click **Compare prices** in the toolbar to open **Where should this run?**: enter what a workload needs (vCPUs, memory, GPUs, architecture) and see where it fits. Nodes with room come first, since they cost nothing more. After them come machine sizes from every compute account, ranked by monthly price, with spot prices if you ask for them. Say how much traffic it sends out a month and each size's price includes what its provider charges for that, at the provider's first-tier rate without free allowances (Hetzner doesn't give a rate, so its sizes say "+ traffic"). Add the regions you want to compare; regions your node pools use are always included. Prices come from each provider (AWS's Price List, Google's Cloud Billing catalog, Azure's Retail Prices, Hetzner's and Lambda's APIs) and are refreshed daily. **Create node** on any size makes that machine, after saying what it costs.

## What services cost

The top of a project shows about what the environment's running services cost a month; click it for each service. A service's cost is its part of each node it runs on: the larger of the CPU, memory and GPUs it reserves there (its requests, or else its memory limit), over what the node has, times what the node costs. A service that reserves nothing is free on a node it shares, so set requests on services to see what they cost.

A machine a compute account created is priced from its provider's price for its size. For any other machine, like a box at home or a Proxmox VM, an install admin enters what it costs a month on **Nodes**. An entered cost also overrides a provider's list price, say for a discount.

Tramline also adds up what each node and service has cost as time passes, every few minutes, and shows what's been spent this month (UTC) beside the estimate, and on each node. It counts only while Tramline runs, at each node's cost at the time, so it's a close estimate rather than your provider's bill. Services that have stopped still count toward their environment's month. Daily figures are kept for 400 days.

## Spot machines

Spot machines (GCP Spot VMs, Azure Spot VMs, AWS spot instances) cost much less, but the provider can take them back at short notice. To use them:

1. In a service's **Settings → Deploy**, turn on **Spot machines** for services that can stop and start elsewhere: web servers, workers, anything without a volume. Services with a volume never run on spot machines.
2. On **Nodes**, create a node pool and turn on **Spot machines**. It's priced and capped at the spot price.

A spot pool's machines take only services that allow spot, and services that allow spot use spot machines first. When a provider takes a machine back, Tramline moves its services as soon as the provider gives notice (two minutes ahead on AWS, about 30 seconds on Google Cloud and Azure), or within a couple of minutes of it going quiet otherwise. It moves the machine's services to other nodes, the pool adds a replacement, and the old node is removed once it's empty. **Create node** in **Where should this run?** also makes a spot machine when you compared spot prices.
