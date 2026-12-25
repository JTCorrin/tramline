# Give Tramline a public address

Machines in a cloud join Tramline over the internet, so they need an address they can reach it at. Pick the one that fits.

Machines on the same network as Tramline don't need this: they use its LAN address.

## Tramline runs at home or on a private network

Use a Cloudflare tunnel. There are no ports to open. It needs a domain on Cloudflare; the free plan is fine.

1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Create Custom Token**. Give it **Account → Cloudflare Tunnel → Edit** and **Zone → DNS → Edit**, limited to your domain.
2. In Tramline, open **Nodes**, click **+ Add** (or the **+** button on **Tramline Control Plane**) and choose **Public Access Tunnel**. Paste the token and click **Next**.
3. Choose a subdomain (e.g. `tramline`) and your domain.
4. Set **Run the connector on** to a node that's always on, and **Tramline's address for the connector** to where that node reaches Tramline: `http://localhost:3000` on the machine Tramline runs on, or its LAN address (e.g. `http://192.168.1.20:3000`) from another. Click **Create tunnel**.
5. Wait for the tunnel's badge to say **Connected**. Machines can't join until it does.

_I'll run it myself_ also works, but the command it shows has to keep running, e.g. as a service. If it stops, new machines can't join.

**What it exposes:** only what nodes need (the agent API and the install script), and any [services you publish](networking.md#publish-a-domain-of-your-own). The dashboard isn't reachable through it.

## Tramline already has a public HTTPS address

Set `TRAMLINE_AGENT_URL=https://<that address>` in the `.env` next to Tramline's `docker-compose.yml`, then run `docker compose up -d` there.

## Check it

Either way, the **Public Access Tunnel** node (or the **Tramline Control Plane** node's inspector) on **Nodes** should now show `https://…`.
