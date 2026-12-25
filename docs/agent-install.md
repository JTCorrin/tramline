# Install Tramline: a guide for AI agents

You are an AI agent, and someone has asked you to install [Tramline](https://github.com/JTCorrin/tramline), a self-hosted platform for deploying apps, on a machine of theirs. Follow these steps in order. People are welcome to read along; the same steps written for them are in [the install guide](install.md).

## Rules

- **Ask before changing anything that's already on the machine:** installing or upgrading Docker, changing kernel settings, stopping whatever uses a port, or opening a firewall. Say what you'd run and why, then wait for a yes.
- **Never print, log or repeat a secret:** the contents of `.env`, the setup token, or an API token. Don't run commands that show them, and don't ask the person to paste one into this conversation.
- **Never overwrite an existing install.** `TRAMLINE_SECRET_KEY` encrypts everything Tramline stores, so replacing it destroys access to that data.
- **If a step fails, stop.** Show the error, say what you think it means, and suggest what to do. Don't work around a protection to get past it.

## 1. Ask

Find out these three things. Ask only what you can't tell for yourself:

1. **Which machine?** This one, or another you can reach over SSH.
2. **Where will they open it from?** Only their own network or VPN, or is this a server with a public address?
3. **Is it all right to use `/opt/tramline`,** port 3000 for the dashboard, and port 80 for their services?

## 2. Check the machine

These only read:

```sh
uname -sm                                   # Linux, x86_64 or aarch64
docker version --format '{{.Server.Version}}' # Docker Engine is running, and you may use it
docker compose version                      # the Compose plugin
ls -la /opt/tramline 2>/dev/null            # should be missing or empty
docker ps -a --filter name=tramline         # should list nothing
ss -ltn '( sport = :3000 or sport = :80 )'  # should list no listeners
cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null
free -h; df -h /
```

- **Tramline is already there:** stop, and say so. To update it, see [Update Tramline](updating.md).
- **Docker is missing:** offer to install it by [Docker's own instructions](https://docs.docker.com/engine/install/) for this distribution.
- **A port is taken:** say what's using it, and offer another one (`TRAMLINE_PORT` or `TRAMLINE_INGRESS_PORT` in step 3).
- **The last setting prints `1`** (Ubuntu 23.10 and later): builds from source and image scans will fail until it's `0`. Explain that this lifts one of Ubuntu's protections for the whole machine, and offer to run:

  ```sh
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  echo 'kernel.apparmor_restrict_unprivileged_userns = 0' | sudo tee /etc/sysctl.d/60-tramline-builds.conf
  ```

## 3. Install

Choose the address first:

- **On their own network:** `URL=http://<the machine's LAN address>:3000` and `BIND=0.0.0.0`.
- **On a server with a public address:** `URL=http://localhost:3000` and `BIND=127.0.0.1`. The dashboard then isn't exposed, and they reach it over SSH. If they'd rather have it on a domain with HTTPS, install it this way first, then follow [the install guide](install.md#on-a-server-with-a-public-address).

Then, with those two values filled in:

```sh
set -eu
URL=http://192.168.1.20:3000
BIND=0.0.0.0
sudo install -d -m 750 -o "$(id -un)" /opt/tramline
cd /opt/tramline
[ ! -e .env ] || { echo "/opt/tramline/.env exists: stop" >&2; exit 1; }
curl -fsSLO https://github.com/JTCorrin/tramline/releases/latest/download/docker-compose.yml
(umask 077; printf 'TRAMLINE_SECRET_KEY=%s\nTRAMLINE_URL=%s\nTRAMLINE_BIND=%s\n' "$(openssl rand -base64 32)" "$URL" "$BIND" > .env)
docker compose pull
docker compose up -d
```

If they chose other ports, add `TRAMLINE_PORT=…` or `TRAMLINE_INGRESS_PORT=…` to `.env` before `docker compose up -d`, and use the same port in `URL`.

## 4. Check it's running

```sh
cd /opt/tramline
for i in $(seq 30); do curl -fsS http://127.0.0.1:3000/api/health && break; sleep 2; done
docker compose ps
```

(Use their port, if they chose another.) You want `{"ok":true}`, and both `web` and `agent` up. If not, read `docker compose logs --tail 50 web agent`.

## 5. Hand over to the person

They create the account, so that you never see their password. Tell them to:

1. **Open Tramline** at the address from step 3. On a server with a public address, they first run this on their own computer and leave it running, then open `http://localhost:3000`:

   ```sh
   ssh -L 3000:localhost:3000 <user>@<server>
   ```

2. **Create an account** and name their organization.
3. **Claim the install:** open **Nodes** from the account menu (top right), and paste the setup token. They get it by running this themselves, on the machine:

   ```sh
   cd /opt/tramline && docker compose exec web cat /data/setup-token
   ```

4. **Save a copy of `/opt/tramline/.env`** somewhere safe, such as a password manager. Without its key, neither the database nor a backup of it can be read.

Wait until they say it's done.

## 6. Connect yourself

Tramline has an MCP server at `<address>/mcp`. Ask the person to create a token under **Settings → API tokens**, with `read`, `write` and `deploy` turned on, and an expiry. Leave `admin` off: it's only for managing machines.

They add it to your client's configuration themselves, so the token stays out of this conversation. For Claude Code, they run this in their own terminal:

```sh
read -rs TOKEN   # paste the token, then press Enter
claude mcp add tramline --transport http <address>/mcp --header "Authorization: Bearer $TOKEN"
unset TOKEN
```

Other clients need the same URL and header. They may have to restart you before you see the tools. Then check it works by calling `list_projects`.

## 7. Finish

Tell them, briefly:

- where Tramline is, and that its files are in `/opt/tramline`;
- anything you changed on the machine besides that;
- that updates appear on **Nodes**, with an **Update** button;
- what they could do next. Offer to deploy something: one of their repositories, or [a template](templates.md) (`list_templates` shows them).

Before you deploy, delete or restore anything, say what will happen and get a yes. More about what you can do with Tramline: [AI agents and the MCP server](agents.md).
