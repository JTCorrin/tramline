# Microsoft Azure

Tramline creates nodes as Azure VMs. Each VM boots Ubuntu, installs Docker, and enrolls itself through cloud-init. Removing the node deletes the VM, its disk, its network interface and its public address.

You need three things: a subscription, an app registration with a client secret, and a Tramline URL the VMs can reach.

## Quick start

**You need:** an Azure subscription. A new account's first year includes a free `Standard_B1s`.

**1. Register an app.**

1. Go to **Microsoft Entra ID → App registrations → New registration**, name it `tramline`, and click **Register**. It needs no redirect URI.
2. On its overview page, copy the **Application (client) ID** and the **Directory (tenant) ID**.
3. Under **Certificates & secrets → New client secret**, add a secret and copy its **Value**. It's shown once; the _Secret ID_ is not what you want.

**2. Give it access.** Go to **Subscriptions → (yours)**, copy the **Subscription ID**, then open **Access control (IAM) → Add → Add role assignment**. On the **Privileged administrator roles** tab, choose **Contributor**, select the `tramline` app as the member, and save.

**3. Let the VMs reach Tramline.** VMs in a cloud join over the internet, so they need a public address for Tramline. [Give Tramline a public address](../public-access.md) covers both ways: a Cloudflare tunnel, or an address you already have.

**4. Connect the account.** On **Nodes**, click **+** on the tunnel node (or **+ Add** / <kbd>⌘K</kbd>) and choose **Microsoft Azure**, and fill in the tenant ID, client ID, client secret and subscription ID. That's all you need:

- **Resource group**, **Image** and **Disk size** can stay as they are: a `tramline` group (created for you), Ubuntu 24.04 and a 30 GB disk.
- Leave **Open the mesh port** on. It lets your nodes reach each other over Tramline's encrypted WireGuard network (UDP 51820), and opens nothing else.

Click **Connect**, then **Test connection**.

**5. Add a node.** Click **+** (or **Add machine**) inside your Azure provider group on the canvas, name it, pick a region such as **eastus (East US)** and the **Standard_B1s** size, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

**Create machine** takes up to a minute while the cloud creates it. The node then shows _Waiting to enroll_ for a few minutes while it boots, and moves to the node list once it joins. If it's still waiting after 5 minutes, check that the tunnel says **Connected**. In the portal, everything is in the resource group `tramline`.

**6. Clean up.** Click **Remove** on the node. Tramline deletes the VM, its disk, network interface and public IP. The region's network and security group stay; they cost nothing.

**If it goes wrong**

- _"not registered to use namespace":_ under **Subscription → Resource providers**, register **Microsoft.Compute** and **Microsoft.Network**.
- _Authorization failed:_ the role assignment in step 2 is missing, or hasn't applied yet. It can take a few minutes.
- _Quota or SKU not available:_ pick another size or region, or request more under **Subscription → Usage + quotas**.

## The subscription

- **Free tier:** a new account's first year includes 750 hours a month of a `Standard_B1s`, enough for one small node.
- **Resource providers:** under Subscription → Resource providers, check that **Microsoft.Compute** and **Microsoft.Network** are registered. Testing the account says so if one isn't.
- **Quota:** new subscriptions have small vCPU quotas per region. Request more under Subscription → Usage + quotas if a size is refused. Spot VMs count against a separate quota, **Total Regional Spot vCPUs**, not the regular or per-family vCPU quotas, so a spot VM can be refused while on-demand ones of the same size still fit, and the other way round.
- **Prices:** offers show Azure's hourly pay-as-you-go price and spot price for Linux in US dollars, from the public Azure Retail Prices API, so your agreement's discounts aren't included. Egress shows Azure's first-tier internet rate for North America and Europe ($0.087/GB after the first free 100 GB); other regions cost more. Prices are kept for a day. If the API can't be reached, sizes are still offered, without prices.

## An app registration

1. Under Microsoft Entra ID → App registrations, create a registration, e.g. `tramline`. It needs no redirect URI.
2. On its overview page, copy the **Application (client) ID** and the **Directory (tenant) ID**.
3. Under Certificates & secrets → Client secrets, add a secret and copy its **Value**. It is shown once; the Secret ID is not what you want.
4. Give the app a role. Under the subscription (or a resource group you made for Tramline) → Access control (IAM) → Add role assignment, give it **Contributor**.
   - On the subscription, Tramline creates its resource group itself.
   - On one resource group, Tramline uses only that group. Enter its name in the account form.

Enter the IDs and the secret under Nodes → Compute accounts → Microsoft Azure. Tramline stores the secret encrypted and never shows it again. When the secret expires, edit the account and paste a new one.

## Reaching Tramline

VMs enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a [Cloudflare tunnel](../public-access.md) when Tramline runs at home.

## What Tramline creates

All of it is in one resource group (`tramline` unless you choose another), and all of it carries the tag `tramline`.

- **Per node:** a VM named after the node, plus `<name>-ip` (a static public address), `<name>-nic` and `<name>-disk`.
  - The VM runs Ubuntu 24.04 as a Trusted Launch VM (Secure Boot and vTPM).
  - It has no password. Its SSH key is generated and thrown away, so nobody can sign in; Tramline never needs SSH.
  - Its cloud-init comes in `customData`, which Azure's metadata service doesn't return, so containers on the node can't read the join token.
- **Per region:** a virtual network `tramline-<region>` and a security group `tramline-<region>`, with a rule allowing UDP 51820 for the mesh. Turn off "Open the mesh port" to leave it closed and manage the rule yourself. A group that already exists keeps its other rules.
- **Mesh:** each node's public address is known before it boots, and it offers that as its mesh endpoint, so nodes elsewhere reach it directly.
- **Edge nodes:** the security group is shared by the region's nodes, so it gets no broad rule. Turning on a node's Edge switch adds its NIC to the application security group `tramline-edge-<region>` (created the first time), and the rule `tramline-edge` in `tramline-<region>` allows TCP 80 and 443 from anywhere to members of that group only. Turning it off takes the NIC out of the group; the group and the rule stay. Caddy on the node only answers for hostnames with a public domain, and services only open ports on the node when you give them [public ports](../public-ports.md), so the rest of it stays private. SSH stays closed. Contributor covers all of it.
- **Public ports:** when a service on a node has [public ports](../public-ports.md), its machine gets an application security group of its own, `tramline-ports-<name>`, which only its NIC joins. Rules named `tramline-ports-<name>-<hash>` in the security group `tramline-<region>` open those ports to that group only.
  - There is one rule for each different list of addresses: ports open to anyone share one. Their priorities are from 2000 up, so a deny rule of your own with a lower number wins.
  - When ports change, new rules are made before old ones are deleted, so a port that stays keeps working. After a port closes, connections already open [last until they end](https://learn.microsoft.com/azure/virtual-network/network-security-groups-overview); new ones are refused.
  - When the last port closes, the NIC leaves the group, and the rules and the group are deleted. Removing the node deletes them too.
  - The rules of one security group can name [at most 100 application security groups](https://learn.microsoft.com/azure/azure-resource-manager/management/azure-subscription-service-limits#azure-resource-manager-virtual-networking-limits), so about 99 nodes in a region can have public ports. Contributor covers all of it.
- **Sending mail:** Azure [blocks outgoing connections to port 25](https://learn.microsoft.com/troubleshoot/azure/virtual-network/troubleshoot-outbound-smtp-connectivity) on the internet, except in Enterprise Agreement and Microsoft Customer Agreement for enterprise subscriptions, and doesn't lift this for pay-as-you-go or free ones. A mail server can receive mail, but has to send through a relay on port 587, which isn't blocked.
- **Spot VMs:** when you choose spot prices, the VM is created with `priority: Spot`, `evictionPolicy: Delete` and `billingProfile.maxPrice: -1`. You pay the spot price, never more than the on-demand price, and Azure evicts it only when it needs the capacity back, not because the price rose. Evicting deletes the VM rather than stopping it, so Tramline sees it gone and replaces the node. The NIC and OS disk are deleted with the VM (`deleteOption: Delete`, as for every VM), and a spot VM's NIC also carries `deleteOption: Delete` on its public address, so an eviction leaves nothing billed behind. Sizes Azure has no spot price for, such as the B series (which can't be spot), aren't offered at spot prices. Contributor covers spot VMs too.
- **Safety:** Tramline only lists, deletes and changes tagged resources, so an app with wider permissions still can't delete your other VMs. A create that fails removes what it made.

## Conformance against a real subscription

```sh
TRAMLINE_AZURE_TENANT=… TRAMLINE_AZURE_CLIENT=… TRAMLINE_AZURE_SECRET=… \
TRAMLINE_AZURE_SUBSCRIPTION=… TRAMLINE_AZURE_REGION=eastus \
  pnpm --filter @tramline/adapter-azure test
```

It creates a `Standard_B1s` in the resource group `tramline-conformance`, checks that it's listed, opens and closes its edge ports and public ports, deletes it, and checks nothing is left behind. The group, its network and its shared security groups stay, for the next run.
