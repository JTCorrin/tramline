# Variables

Each service has its own variables in each environment, on its **Variables** tab. Like other changes, they're staged until you deploy.

## Reference another service

Type `${{` in a value and Tramline suggests what you can use. The canvas draws a line between services that are connected this way.

| Write                              | To get                                                |
| ---------------------------------- | ----------------------------------------------------- |
| `${{Postgres.DATABASE_URL}}`       | A variable of the service named Postgres              |
| `${{shared.KEY}}`                  | A shared variable of this environment                 |
| `${{KEY}}`                         | Another variable of the same service                  |
| `${{api.TRAMLINE_PRIVATE_DOMAIN}}` | Where the service named api is on the private network |

You can mix them with text, as in `http://${{api.TRAMLINE_PRIVATE_DOMAIN}}:3000`.

## Shared variables

Click **Shared variables** above the canvas for values that several services need. Services get them only where they reference them, as `${{shared.KEY}}`.

## Variables Tramline provides

| Variable                                               | What it is                                    |
| ------------------------------------------------------ | --------------------------------------------- |
| `PORT`                                                 | The port set in **Settings → Networking**     |
| `TRAMLINE_PUBLIC_DOMAIN`                               | The service's public address, when it has one |
| `TRAMLINE_PRIVATE_DOMAIN`                              | Its name on the environment's private network |
| `TRAMLINE_VOLUME_MOUNT_PATH`                           | Where its volume is mounted, when it has one  |
| `TRAMLINE_SERVICE_ID`, `TRAMLINE_SERVICE_NAME`         | The service                                   |
| `TRAMLINE_ENVIRONMENT_ID`, `TRAMLINE_ENVIRONMENT_NAME` | The environment                               |

## Seal a secret

Values are encrypted wherever they're stored. **Seal** goes further: a sealed value is never shown again, in the dashboard or through the API, though services still receive it and references to it still work. You can replace or delete a sealed variable, but not unseal it.

Sealed values, and values that look like secrets, are masked in deployment logs. Masking stops accidents. It can't stop code that is given a secret from leaking it on purpose.

## When a change rebuilds

A change to variables alone runs the image already built, which takes seconds. Two things make Tramline build again: a variable that frameworks bake into a build (`NEXT_PUBLIC_…`, `VITE_…`, `PUBLIC_…`), or **Settings → Build → Rebuild when variables change**, for a build that reads other variables.
