# Vultr

Tramline creates nodes as Vultr Cloud Compute instances. Each instance boots Ubuntu, installs Docker, and enrolls itself through cloud-init. Removing the node deletes the instance.

You need two things: a Vultr API key, and a Tramline URL the instances can reach.

## 1. An API key

1. In the [Vultr customer portal](https://my.vultr.com/), open **Account → API** and enable the API if it isn't already. Copy the **API key**.
2. Still on that page, set **Access Control**. A Vultr key can't be limited to some products: it can do anything your account can. What you can limit is where it's used from, so add only the public address Tramline reaches the internet from (e.g. `198.51.100.7/32`) and remove anything broader. Requests from any other address are refused, so a leaked key is no use elsewhere. If Tramline's public address changes (a home connection, say), update the list, or Tramline gets "rejected the API key".
3. For a key that isn't your own, add a user under **Account → Users** with API access, and use that user's key. Removing the user revokes the key, and you can give it its own Access Control.

Enter the key under Nodes → Compute accounts → Vultr. Tramline stores it encrypted and never shows it again. Testing the account reads the account's firewall groups, which also finds a group with Tramline's names that it didn't make.

- **Limits:** new accounts have a monthly spending limit and a cap on instances. Vultr raises them on request.
- **Prices:** Vultr bills by the hour up to the plan's monthly price, so offers show the hourly rate or the monthly price ÷ 730, whichever is lower, using the region's own price where it differs (São Paulo costs more, say). Each plan includes some traffic out a month, pooled across your instances, and Tramline's estimates charge only what's past it, at Vultr's published overage rate of $0.01/GB.

## 2. Reaching Tramline

Instances enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a Cloudflare tunnel set up under Nodes → Public access when Tramline runs at home.

## What Tramline creates

- **Per node:** an instance whose label and hostname are the node's name, with the tag `tramline`.
  - It runs Ubuntu 24.04 x64; Tramline looks the image up in `GET /os` rather than relying on an ID. Sizes are the region's Cloud Compute plans (regular, High Frequency, High Performance) and Optimized Cloud Compute plans, up to 16 vCPUs, with the disk that comes with the plan. Left out: the IPv6-only plans (`…-v6`, the cheapest), since the mesh and edge nodes need a public IPv4 address; the free-tier plan; GPU plans; and the VX1 plans that boot from block storage.
  - **Root password:** Vultr gives every instance one, and its API has no way to ask it not to. Tramline never keeps it, turns off the activation email that would send it to you, and cloud-init locks it on first boot, before enrolling. No SSH key is needed, and none is added: the firewall keeps SSH closed anyway.
  - It gets no IPv6 address and no automatic backups.
- **The address:** a node's mesh endpoint is its public IPv4. Vultr could reserve an address before the instance, as Hetzner does, but a reserved IPv4 costs $3 a month on its own, as much as the cheapest plan, and a deleted one counts against the account's quota for a day. So the instance gets its address from Vultr when it's created, and cloud-init reads it from Vultr's metadata service (`169.254.169.254/v1/interfaces/0/ipv4/address`) and offers it as the endpoint. Tramline also waits up to two minutes for Vultr to assign it, so the node shows its address from the start; if Vultr is slower, the node still enrolls and the address appears later.
- **Mesh:** the firewall group `tramline-mesh` (made once per account) lets in UDP 51820 from anywhere and nothing else, so SSH is closed too. Every node starts in it. Rules you add to it stay.
- **Edge nodes:** a Vultr instance belongs to one firewall group at most, so turning on a node's Edge switch moves it to a second group, `tramline-edge` (made the first time), which lets in UDP 51820 and TCP 80 and 443. Turning it off moves it back to `tramline-mesh`; the group stays. Only that instance is opened. Caddy on the node only answers for hostnames with a public domain, and services never get host ports, so the rest of the node stays private.
- **Safety:** Tramline only lists, deletes and changes instances with its tag, so a key for an account with other servers still can't touch them. Firewall groups have no tags, so a group counts as Tramline's when it has Tramline's name and a rule whose notes start with `tramline`; it won't use or change a group with one of its names that it didn't make. A create that fails deletes the instance it made. If Vultr won't delete it straight away, it keeps its tag, so it shows up among the account's leftover machines, where you can remove it.

## Grow a disk

Not from Tramline: a Vultr disk comes with the plan, and only a bigger plan (more CPU, memory and cost too) grows it. Change the plan in the Vultr portal, or add the node again with a bigger size.

## Conformance against a real account

```sh
TRAMLINE_VULTR_API_KEY=… TRAMLINE_VULTR_REGION=ewr TRAMLINE_VULTR_OFFER=vc2-1c-1gb \
  pnpm --filter @tramline/adapter-vultr test
```

It creates an instance of that size, checks that it's listed, opens and closes its edge ports, deletes it, and checks nothing is left behind. The firewall groups stay, for the next run.
