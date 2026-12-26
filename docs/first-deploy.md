# Your first deploy

This takes about ten minutes. You'll run a web app and a database, connect them, and see how changes work in Tramline. You need [Tramline installed](install.md) and an account.

**Prefer to follow along in Tramline?** On a project's canvas, choose **Show me how**, or press <kbd>⌘K</kbd> and choose **Guide…**. See [Guides on the canvas](guides.md).

## 1. Create a project

On **Projects**, create one and name it, say, `Shop`. A project opens on its canvas, with one environment called `production`.

## 2. Add a service

1. Right-click the canvas, or press <kbd>⌘K</kbd> (<kbd>Ctrl</kbd> <kbd>K</kbd> on Windows and Linux).
2. Choose **Docker Image** and enter `traefik/whoami`, a tiny web server that prints each request it gets.
3. Open the service and go to **Settings → Networking**. Set **Port** to `80` and turn on **Public domain**.

Nothing is running yet. The bar at the top of the canvas shows your staged changes.

## 3. Deploy

Click **Deploy** on the bar. Open the service's **Deployments** tab to watch its logs. When it says **Online**, its address appears on the service.

On a new install, that address ends in `.localhost`, so it only opens in a browser on the machine Tramline runs on. To open services from anywhere else, [give them a domain](install.md#a-domain-for-your-services).

## 4. Add a database and connect it

1. Right-click the canvas and choose **Database → PostgreSQL**.
2. Open your first service's **Variables** tab. Add a variable called `DATABASE_URL`, and type `${{` in its value. Tramline suggests what you can reference: choose `Postgres.DATABASE_URL`.
3. A line appears on the canvas between the two. Click **Deploy**.

The app now gets the database's address and password, and you never had to copy either.

## 5. Undo something

The **Deployments** tab lists a service's last 50 deployments. Click **Rollback** on an older one to go back to it. Older ones are removed 30 days after they stop.

## Next

- [Deploy your own code](deploys.md) from GitHub
- [Set up backups](backups.md) before you store anything that matters
- [Put a service on your own domain](networking.md#publish-a-domain-of-your-own)
- [Start from a template](templates.md) instead
