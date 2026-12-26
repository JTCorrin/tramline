# Networking and domains

Each service in an environment can be reached in a few ways:

- **From other services:** its private name, `<service>.<environment>.tramline.internal`, on its port. Use a reference rather than typing it: `${{ api.TRAMLINE_PRIVATE_DOMAIN }}`. Nothing outside the environment can reach it.
- **A generated public domain:** in **Settings → Networking**, give the service a **port** and turn on **Public domain**. It's served at `<service>-<id>.<base domain>`, over HTTPS once `TRAMLINE_BASE_DOMAIN` is a real domain pointed at your edge nodes. Without one, it's a `*.localhost` name that only works on the machine Tramline runs on.
- **A domain of your own** (below), through the tunnel or through DNS you manage.
- **Databases from outside:** Postgres can have a TLS-only **TCP proxy**, open only to the addresses you allow.
- **Anything that isn't HTTP**, like mail: a [public port](public-ports.md) on the machine it runs on.
- **Just for you and your team:** **Open** on a private service (below).

Inside the service, `TRAMLINE_PUBLIC_DOMAIN` is the address the public uses: its first verified custom domain if it has one, else its generated domain. Publishing a domain shows as a change on the changes bar; deploy it and the service's containers get the new address.

## Open a private service

A service with a port but no public domain (Supabase's Studio, an admin panel, a queue's dashboard) has an **Open** button at the top of its panel. It opens the service in a new tab, at an address of its own, for the person who clicked and nobody else:

- **The address** is made the first time anyone opens the service: `<service>-<id>.<your tunnel's domain>` through the Cloudflare tunnel when there is one (Tramline makes the DNS record), else under the base domain, through the edge nodes.
- **Who gets in:** each click gives that person a key of their own, good for 12 hours. It travels after the `#` in the address, which browsers never send anywhere, and becomes a cookie for that address alone. The edge lets in only requests carrying a key; anything else gets a page saying the service is private, and never reaches it.
- **Who can open it:** anyone in the organization. Someone who leaves it loses their keys within half a minute.

Opening needs an agent that keeps the address private (the one running the tunnel's connector, or an edge node); Tramline says which to update if one is too old, and never gives the address to an older agent, which would serve it to anyone.

## Publish a domain of your own

With a **Public Access Tunnel** set up on **Nodes**, and its connector running on a node:

1. Open the service, then **Settings → Networking**, and make sure it has a **port**.
2. Under **Custom domains**, leave **Through the tunnel** selected, enter a name under your domain (e.g. `api.example.com`), and click **Publish**.

Tramline creates the DNS record and the tunnel route itself, and it's live at `https://api.example.com` within a minute. There are no ports to open, and Cloudflare provides the certificate. Only services you publish are reachable; databases and everything else stay private. Removing the domain unpublishes it again.

Without a tunnel, choose **DNS I manage**: point a CNAME at Tramline's edge nodes and add the TXT record it shows, to prove the domain is yours. Until then another organization on the same Tramline can add it too: whoever proves it first has it.
