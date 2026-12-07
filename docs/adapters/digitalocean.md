# DigitalOcean

Tramline creates nodes as DigitalOcean Droplets. Each Droplet boots Ubuntu, installs Docker, and enrolls itself through cloud-init. Removing the node deletes the Droplet.

You need two things: a personal access token that can create Droplets and firewalls, and a Tramline URL the Droplets can reach.

## 1. A token

In the [DigitalOcean control panel](https://cloud.digitalocean.com/), go to **API → Tokens → Generate New Token**. Give it a name, e.g. `tramline`, and pick an expiration. If it expires, Tramline stops being able to manage Droplets until you edit the account with a new token, so pick one you'll remember or **No expiry**.

For its scopes, choose **Full Access**, or **Custom Scopes** with exactly these:

| Resource | Scopes               | Why                                                                  |
| -------- | -------------------- | -------------------------------------------------------------------- |
| droplet  | create, read, delete | the nodes                                                            |
| firewall | create, read, update | `tramline-mesh` and `tramline-edge`, and adding Droplets to the edge |
| ssh_key  | create, read         | the throwaway key, so no root password is emailed                    |
| tag      | create, read         | the `tramline` tag that marks Tramline's Droplets                    |
| image    | read                 | the Ubuntu image                                                     |
| actions  | read                 | waiting for a Droplet to be created                                  |
| regions  | read                 | regions                                                              |
| sizes    | read                 | sizes and their prices                                               |

Copy the token (it starts with `dop_v1_`): it is shown once. Enter it under Nodes → Compute accounts → DigitalOcean. Tramline stores it encrypted and never shows it again. Testing the account checks the token with a read; whether it can write only shows when the first Droplet is created.

A token works for the team it was made in. Tramline only touches Droplets with its tag, but a team of its own keeps things tidy.

- **Limits:** new accounts can only run a few Droplets at once. DigitalOcean raises the limit on request.
- **Prices:** offers show each size's hourly price, or its monthly price spread over 730 hours when that's lower. Droplets are billed by the second up to a monthly cap, so one that runs all month costs the monthly price. Sizes without a cap (the `s5-` ones) cost their hourly price.
- **Traffic:** each size includes some transfer out a month (its `transfer`, in TB; DigitalOcean shows 1 TB as 1,000 GiB, which Tramline counts as 1,000 GB). Past that, it's $0.01 per GiB, which Tramline counts as $0.01 per GB. DigitalOcean pools transfer across all of an account's Droplets, so the per-machine allowance in price comparisons is conservative: a node that sends a lot can use what quieter Droplets don't.

## 2. Reaching Tramline

Droplets enroll over the internet, so Tramline needs an address they can reach. That can be its own public HTTPS address, or a Cloudflare tunnel set up under Nodes → Public access when Tramline runs at home.

## What Tramline creates

- **Per node:** a Droplet named after the node, with the tag `tramline`.
  - It runs Ubuntu 24.04 (`ubuntu-24-04-x64`). Sizes are the region's available sizes up to 16 vCPUs; all of DigitalOcean's are x86. GPU Droplets are left out: they need their own images, and DigitalOcean lists them apart from other Droplets. The disk is the size's own.
  - It has no root password. Its SSH key, `tramline-no-login`, is generated once per account and its private half thrown away, so nobody can sign in; Tramline never needs SSH. The web console's agent, monitoring, backups and IPv6 are turned off.
- **The address:** every Droplet has a public IPv4 (Tramline asks for public networking), and keeps it until it's deleted, even while powered off. Cloud-init reads it from the Droplet's metadata service and offers it as the node's mesh endpoint, so nodes elsewhere reach it directly. Tramline doesn't use a reserved IP: one can only be assigned once the Droplet is running, traffic to it arrives on the Droplet's anchor address while replies leave from its own address (which breaks WireGuard without routing changes), and an unassigned one is billed.
- **Mesh:** the cloud firewall `tramline-mesh` (made once per account) applies to the tag `tramline`, so every node gets it as it's created. It lets in UDP 51820 from anywhere and nothing else, so SSH is closed too, and lets everything out.
- **Edge nodes:** turning on a node's Edge switch adds that Droplet, by ID, to a second firewall, `tramline-edge` (made the first time). It lets in TCP 80 and 443 from anywhere; DigitalOcean combines the rules of every firewall on a Droplet. Turning it off takes the Droplet out; the firewall stays. Caddy on the node only answers for hostnames with a public domain, and services never get host ports, so the rest of the node stays private.
- **Safety:** Tramline only lists, deletes and changes Droplets with its tag, so a token for a shared account still can't delete your other Droplets. Don't put the `tramline` tag on a Droplet of your own: Tramline would treat it as a node, and the mesh firewall would apply to it. A create that fails removes the Droplet.
  - DigitalOcean firewalls and SSH keys have no labels, so Tramline recognises its own by their contents: a firewall with its name and exactly the rules it gives it (and, for `tramline-edge`, applied to no tag), and an ed25519 key with its name whose comment is `tramline-no-login`. It won't use or change one with those names that doesn't match. To open more ports on nodes, add a firewall of your own rather than editing Tramline's; editing them makes Tramline refuse to use them.

## Not supported

- **Growing a disk** from Tramline: DigitalOcean only grows a Droplet's disk by moving it to a bigger size, which changes its CPU, memory and price, needs it powered off, and can't be undone. Resize it in the control panel if you need to; or attach a volume.
- **Spot machines:** DigitalOcean has none for ordinary Droplets.

## Conformance against a real account

```sh
TRAMLINE_DIGITALOCEAN_TOKEN=… TRAMLINE_DIGITALOCEAN_REGION=nyc3 TRAMLINE_DIGITALOCEAN_OFFER=s-1vcpu-512mb-10gb \
  pnpm --filter @tramline/adapter-digitalocean test
```

It creates a Droplet of that size, checks that it's listed, opens and closes its edge ports, deletes it, and checks nothing is left behind. The firewalls, the tag and the SSH key stay, for the next run.
