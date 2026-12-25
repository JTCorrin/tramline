# Proxmox VE

Tramline creates nodes on Proxmox by cloning a cloud-init template. Each VM boots, installs Docker if its image lacks it, and enrolls itself. Removing the node destroys the VM.

You need three things: a template, an API token, and a Tramline URL the VMs can reach.

## Quick start

**You need:** shell access to a Proxmox host, and Tramline running where the new VMs can reach it.

**1. Make a cloud-init template.** On the Proxmox host (change `local-lvm` and `vmbr0` if yours differ):

```sh
wget https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2
qm create 9000 --name debian-12-cloud --memory 2048 --cores 2 \
  --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-pci
qm set 9000 --scsi0 local-lvm:0,import-from=$PWD/debian-12-genericcloud-amd64.qcow2
qm set 9000 --ide2 local-lvm:cloudinit --boot order=scsi0 \
  --serial0 socket --vga serial0 --ipconfig0 ip=dhcp
qm resize 9000 scsi0 +30G
qm template 9000
```

**2. Create an API token.** Still on the host:

```sh
pveum role add TramlineProvisioner -privs "VM.Allocate VM.Clone VM.Audit \
  VM.Config.CPU VM.Config.Memory VM.Config.Options VM.Config.HWType VM.Config.Disk \
  VM.PowerMgmt Datastore.AllocateSpace Datastore.Audit Sys.Audit SDN.Use"
pveum user add tramline@pve
pveum aclmod / -user tramline@pve -role TramlineProvisioner
pveum user token add tramline@pve tramline --privsep 0
cat /etc/pve/pve-root-ca.pem
```

Keep the token's value, which is shown once, and the certificate that `cat` prints.

Running this again? Lines that already ran fail with "already exists", which is harmless, but an existing token's value can't be shown again. Replace the token to get a new one, and bring the role's permissions up to date:

```sh
pveum user token remove tramline@pve tramline
pveum user token add tramline@pve tramline --privsep 0
pveum role modify TramlineProvisioner -privs "VM.Allocate VM.Clone VM.Audit \
  VM.Config.CPU VM.Config.Memory VM.Config.Options VM.Config.HWType VM.Config.Disk \
  VM.PowerMgmt Datastore.AllocateSpace Datastore.Audit Sys.Audit SDN.Use"
```

Removing the token disconnects any Tramline account that used it, so update that account's secret too.

**3. Let the VMs reach Tramline.** VMs can't reach `localhost`. Open Tramline at its LAN address, and set `TRAMLINE_URL` to it (`http://<lan-ip>:3000`) in the `.env` next to its `docker-compose.yml`; after a change, run `docker compose up -d` there. Clicking the **Tramline Control Plane** node on **Nodes** shows that address.

**4. Connect the account.** On **Nodes**, click **+ Add** (or press <kbd>⌘K</kbd>). If you haven't set up a Cloudflare tunnel, click the **Running on a LAN or already have a public URL?** option at the bottom of the menu, then choose **Proxmox VE**:

| Field            | Value                                                           |
| ---------------- | --------------------------------------------------------------- |
| Proxmox URL      | `https://<host>:8006`, using the name on the host's certificate |
| API token ID     | `tramline@pve!tramline`                                         |
| API token secret | the value from step 2                                           |
| CA certificate   | the PEM from step 2                                             |
| Template VM ID   | `9000`                                                          |

Click **Connect**. Your Proxmox account appears as a provider group on the canvas; click its header to open **Settings → Test connection**. It should say _connected_.

**5. Add a node.** Click **+** (or **Add machine**) inside your Proxmox provider group, name it, pick a host under **Region** and **Small** under **Size**, then **Create machine**. Leave **Start cordoned** off. With it on, the node joins but runs nothing until you uncordon it.

Creating it can take a minute or two while Proxmox clones the template. The node appears inside the provider group as _Waiting to enroll_ while it boots, and switches to _online_ once it joins.

**6. Clean up.** Click the machine on the canvas (or right-click it) and choose **Remove**. Tramline destroys the VM. It only ever destroys VMs tagged `tramline`.

**If it goes wrong**

- _The test fails on the certificate:_ the URL's hostname must match the certificate. Try the host's name instead of its IP.
- _Stuck on Waiting to enroll:_ open the VM's console in Proxmox. Usually it got no IP address, or it can't reach the address from step 3.

## A cloud-init template

Any cloud image with cloud-init works (Debian, Ubuntu, Fedora, Rocky…). On a Proxmox host, for Debian 12:

```sh
wget https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2
qm create 9000 --name debian-12-cloud --memory 2048 --cores 2 \
  --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-pci
qm set 9000 --scsi0 local-lvm:0,import-from=$PWD/debian-12-genericcloud-amd64.qcow2
qm set 9000 --ide2 local-lvm:cloudinit --boot order=scsi0 \
  --serial0 socket --vga serial0 --ipconfig0 ip=dhcp
qm resize 9000 scsi0 +30G
qm template 9000
```

- **The network** must give the VM an address: DHCP as above, or the template's own `ipconfig0`.
- **The disk** is the size every node gets: Tramline sets CPUs and memory per node, and leaves the disk as it is.

## An API token

The token needs to clone the template, configure, start, stop and delete VMs, and see the hosts. A role with just that:

```sh
pveum role add TramlineProvisioner -privs "VM.Allocate VM.Clone VM.Audit \
  VM.Config.CPU VM.Config.Memory VM.Config.Options VM.Config.HWType VM.Config.Disk \
  VM.PowerMgmt Datastore.AllocateSpace Datastore.Audit Sys.Audit SDN.Use"
pveum user add tramline@pve
pveum aclmod / -user tramline@pve -role TramlineProvisioner
pveum user token add tramline@pve tramline --privsep 0
```

The last command prints the token's secret as `value`. Proxmox shows it only once, so keep it.

### Running it again

The `add` commands fail with "already exists" for anything a previous run created, which is harmless. An existing token's secret can't be shown again, though, so replace the token, and bring the role's permissions up to date in case they came from an older version of this guide:

```sh
pveum user token remove tramline@pve tramline
pveum user token add tramline@pve tramline --privsep 0
pveum role modify TramlineProvisioner -privs "VM.Allocate VM.Clone VM.Audit \
  VM.Config.CPU VM.Config.Memory VM.Config.Options VM.Config.HWType VM.Config.Disk \
  VM.PowerMgmt Datastore.AllocateSpace Datastore.Audit Sys.Audit SDN.Use"
```

`role modify` without `-append` replaces the role's permissions with this list. Removing the token disconnects any Tramline account that used it: edit that account and paste the new secret.

To keep it away from your other VMs, grant the role on a resource pool (`/pool/tramline`), the template and the storage instead of `/`, and set the pool on the account.

Tramline tags every VM it creates `tramline`. It only ever destroys VMs with that tag, so a token with wider permissions still can't make it delete one of your own.

## Connecting the account

In Tramline, open **Nodes**, click **+ Add**, choose **Proxmox VE**, and fill in:

- **Proxmox URL:** e.g. `https://pve.lan:8006`.
- **API token ID and secret:** from [the token above](#an-api-token) (`tramline@pve!tramline`).
- **CA certificate:** for the default Proxmox certificates, paste the PEM contents of `/etc/pve/pve-root-ca.pem`, obtained through a trusted host connection. Use a URL whose hostname matches the server certificate. Publicly trusted certificates need no custom CA. Tramline always validates the certificate chain, validity period and hostname.
- **Certificate fingerprint:** optional extra SHA-256 pin, checked before the API token is sent. A pin alone does not trust a self-signed certificate. Find it under **System → Certificates** or with `openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256`.

- **Template VM ID:** `9000` above.
- **Storage and pool:** optional; where clones' disks go, and the pool they join.
- **Cost per host:** optional. With a monthly cost, each VM size is priced by its share of a host's memory, so Proxmox shows up in price comparisons. Leave it at 0 for hardware that's already paid for.

Then **Test connection**: it checks the token, and that the template exists and is a template.

## How a VM enrolls

Proxmox's API can't upload cloud-init user data, so Tramline points each VM at its seed instead, through the VM's SMBIOS serial (`ds=nocloud;s=<TRAMLINE_URL>/api/agent/v1/seed/<id>/`). On first boot, cloud-init fetches its user data from there and runs it. The user data installs Docker if needed, then runs the same enroll command as any other node.

- **Reaching Tramline:** the VM must reach `TRAMLINE_URL`.
- **The seed's ID** is random, and the seed works only until the VM enrolls or its join token expires (an hour), because the user data holds that token.
- **Waiting:** adding a node waits for the clone to finish, which takes a while for a full clone of a large disk.
- **More than one host:** Proxmox can only clone a template onto another host when the template's disk is on shared storage (Ceph, NFS…). With local storage such as `local-lvm`, it refuses, so add nodes on the template's own host.
- **Warnings:** a Proxmox task that finishes with warnings counts as done, as it does in Proxmox's own task list.

## Sizes

Small (2 vCPU, 4 GB), Medium (4, 8 GB), Large (8, 16 GB) and X-Large (16, 32 GB). Each host only offers the sizes it can fit.

## Checking the adapter against your cluster

The adapter's tests run against a fake Proxmox API. To run the conformance suite against a real cluster, which creates, checks and destroys one small VM:

```sh
TRAMLINE_PROXMOX_URL=https://pve.lan:8006 \
TRAMLINE_PROXMOX_TOKEN_ID='tramline@pve!tramline' \
TRAMLINE_PROXMOX_TOKEN_SECRET=… \
TRAMLINE_PROXMOX_CA_CERTIFICATE="$(cat /trusted/path/pve-root-ca.pem)" \
TRAMLINE_PROXMOX_TEMPLATE=9000 \
TRAMLINE_PROXMOX_NODE=pve1 \
pnpm --filter @tramline/adapter-proxmox test
```
