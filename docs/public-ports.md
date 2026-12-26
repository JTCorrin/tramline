# Public ports

Websites and APIs use a [public domain](networking.md), which serves HTTPS without opening anything on the machine that runs them. Some things don't speak HTTP: a mail server, a game server, SSH for Git. For those, open a **public port**.

## Open a port

Only an install admin can, because it opens a port on one of your machines to the internet.

1. Open the service, then **Settings → Networking → Public ports**, and click **Add port**.
2. Enter the **port** people connect to. If the service listens on another port in its container, enter that as the **container port**.
3. Choose who can connect: **anyone**, or **only these addresses**, a list of IPv4 addresses or blocks.
4. Choose the **machine**. The service runs there, and its ports open on that machine's address.
5. Click **Deploy**.

## The firewall in front of the machine

- **Tramline created the machine:** it opens the ports in the provider's firewall too, a few seconds after you deploy, and closes them once no service uses them. If the provider refuses, the service's public ports setting says why, and Tramline keeps trying. Lambda and Proxmox are the exceptions: open the ports yourself.
- **You added the machine yourself**, or it's behind a router: let the ports through there. Tramline only opens them on the machine.

Many providers also block **outgoing** connections to port 25, which stops a mail server from delivering mail. Some lift it if you ask their support. With the others, send through a mail relay instead. [Run a mail server](mail.md#sending) says which.

## How it works

Connections go straight to the service's container, with nothing in between, so the service sees each client's own address. A mail server needs that to tell spam from mail.

- **One copy:** only one container can hold a port, so a service with public ports runs a single replica. Each deploy stops the old version before it starts the new one, so expect it to be away for a few seconds.
- **IPv4 only:** ports don't open on the machine's IPv6 address. Give the name people connect to an `A` record and no `AAAA` record.
- **No encryption added:** Tramline passes on what it's given, so the service has to do its own TLS. Tramline can [give it a certificate](#a-certificate-for-the-service).
- **Traffic:** these connections don't show in the service's traffic view.
- **Moving the service** to another machine moves its ports, so the address changes. Update your DNS after.

## A certificate for the service

A service that does its own TLS can have the certificate of its own domain, from Let's Encrypt:

1. Under **Settings → Networking → Custom domains**, add the name people connect to, and the `TXT` record that proves it's yours.
2. Point the name at the service's machine with an `A` record. The machine has to be an **edge node**, so that Let's Encrypt can reach it on port 80.
3. Turn on **Give the service its certificate**, and deploy.

The files appear in the container a few seconds after it starts, so have the service wait for them, and again after each renewal:

| File                                | What it is                                               |
| ----------------------------------- | -------------------------------------------------------- |
| `/etc/tramline/certificate/tls.crt` | The certificate, with the ones that vouch for it         |
| `/etc/tramline/certificate/tls.key` | Its private key, only for the user the container runs as |

It has to reload them itself when they change. A domain published through the Cloudflare tunnel can't be used, and neither can a service with a read-only filesystem.

## Limit who can connect

The machine's firewall drops connections from any address that isn't on the list. Tramline won't start the service until the limit is in place, or on a machine where containment is off, as nothing would enforce it there.

It doesn't apply to programs on the machine itself, outside Tramline. And when the machine restarts, Docker can start the service a few seconds before the firewall. Treat the list as a second lock, not the only one, and keep the service's own passwords on.

## Ports you can't use

- 22 (SSH), 80 and 443 (public domains), 2375 and 2376 (Docker), 3000 and 8780 (Tramline), and 30000 to 32767 (Postgres TCP proxies).
- A port another service already opens on the same machine.

If something outside Tramline uses the port, the deploy fails and says it's already allocated.

Databases can't have public ports. Postgres has a TCP proxy instead, which only lets in encrypted connections. See [Databases](databases.md).

## Copies don't get them

New environments, pull request previews and saved templates leave public ports and certificates out. Redeploying an older version keeps the ports as they are now.
