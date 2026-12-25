# Deploy your code

Right-click a project's canvas (or press <kbd>⌘K</kbd>) and add a service from a **GitHub repository** or a **Docker image**. Tramline builds repositories with [Railpack](https://railpack.com), so most need no Dockerfile. If yours has one, set **Builder** to Dockerfile under **Settings → Build**.

![Service settings: GitHub source, deploy on push, builder and watch paths](images/source.png)

## Changes are staged

Adding a service or changing its settings doesn't touch what's running. Changes collect on the changes bar, where you review them and click **Deploy**. Logs stream in as it happens, the new version replaces the old one without downtime, and any old deployment can be rolled back to from the service's **Deployments** tab.

Services with a volume are the exception: the old version stops before the new one starts, since only one can use the data.

## Push to deploy

Connect GitHub once, under **Settings → GitHub**, then every push to a service's branch deploys it.

- **Watch paths** skip pushes that don't matter to a service, such as `docs/**`.
- **Without a public HTTPS address,** GitHub can't tell Tramline about a push, so Tramline checks for new commits every minute instead.

## Variables

Reference one service from another with `${{Postgres.DATABASE_URL}}`, and the canvas draws the connection for you. Values are encrypted, and sealed variables can be written but never read back.

A change to variables alone runs the image already built, in seconds. It's built again only if the variable is one that frameworks bake into a build (`NEXT_PUBLIC_…`, `VITE_…`), or the service is set to **Rebuild when variables change**. **Rebuild** on a deployment builds its commit again.

## Pull request previews

Turn on **Pull request previews** in the environment menu, and every pull request gets its own copy of an environment, building its branch at its own URL, until it closes.

## More

- [Run something before each deploy](builds.md#run-something-before-each-deploy), such as database migrations
- [Put it on your own domain](networking.md#publish-a-domain-of-your-own)
- [Let an AI agent deploy](agents.md)
