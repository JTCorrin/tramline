# Deploy your code

Right-click a project's canvas (or press <kbd>⌘K</kbd>) and add a service from a **GitHub repository** or a **Docker image**. Tramline builds repositories with [Railpack](https://railpack.com), so most need no Dockerfile. If yours has one, set **Builder** to Dockerfile under **Settings → Build**.

![Service settings: GitHub source, deploy on push, builder and watch paths](images/source.png)

## Changes are staged

Adding a service or changing its settings doesn't touch what's running. Changes collect on the changes bar, where you review them and click **Deploy**. Logs stream in as it happens, the new version replaces the old one without downtime, and any old deployment can be rolled back to from the service's **Deployments** tab.

Services with a volume are the exception: the old version stops before the new one starts, since only one can use the data.

## Push to deploy

[Connect GitHub](github.md) once, then every push to a service's branch deploys it.

- **Watch paths** skip pushes that don't matter to a service, such as `docs/**`.
- **Without a public HTTPS address,** GitHub can't tell Tramline about a push, so Tramline checks for new commits every minute instead.

## More

- [Connect services with variables](variables.md)
- [Give each pull request its own environment](environments.md#pull-request-previews)
- [Change how it runs](service-settings.md): replicas, health checks, memory and schedules
- [Run something before each deploy](builds.md#run-something-before-each-deploy), such as database migrations
- [Put it on your own domain](networking.md#publish-a-domain-of-your-own)
- [Let an AI agent deploy](agents.md)
