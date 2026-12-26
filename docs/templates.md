# Templates

A template is a whole stack: its services, volumes, references and generated secrets, wired up. Pick one and it lands on the canvas, ready to review and deploy.

- **A new project:** on **Projects**, click **From a template**.
- **An existing project:** right-click the canvas and choose **Template…**, or press <kbd>⌘K</kbd> and type the template's name. An empty canvas also offers **Start from a template**.

Each template says what it adds (its services, which ones get a public domain or a volume, and about how much memory it reserves) and asks a few questions, like your site's URL. **Add to canvas** stages its services so you can look them over first. **Deploy** adds them and deploys straight away.

The gallery today:

| Template        | What it is                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Supabase**    | Postgres, Auth, the REST API, Realtime, Storage, Edge Functions and Studio, behind its API gateway on one public domain |
| **Convex**      | Self-hosted reactive backend, HTTP actions and dashboard                                                                |
| **n8n**         | Workflow automation, with its own Postgres                                                                              |
| **Forgejo**     | Git hosting with its own Postgres and a CI runner that needs no Docker                                                  |
| **Mail server** | Email for your own domain, with webmail. See [Run a mail server](mail.md)                                               |
| **Uptime Kuma** | Uptime monitoring with a status page                                                                                    |

Every image is pinned by digest and scanned like any other. Generated secrets (passwords, keys, signed JWTs) are new in each environment and sealed, so they're never shown, only used. A template can't ask for anything a service you build by hand couldn't: no host mounts and no privileges. One of Tramline's own that opens [ports to the internet](public-ports.md), like the mail server, says which, asks for the machine, and only an install admin can add it. Templates can also write config files into a container (Supabase's gateway config and its database setup, say), with `${{ KEY }}` in them filled in from the service's variables when it deploys.

## Your own templates

An environment can be saved as a template for your organization: open the environment menu and choose **Save as template…**. It shows up in the gallery under **Your organization's**, for anyone in the organization to add to another project, and nobody outside it sees it.

- **What goes in:** each service as it would be on the environment's next deploy, with its image pinned to the digest it last ran. Start order, ports, domains, resources and config files come too.
- **No secrets:** sealed variables, and any whose name says they're a credential (a database's password, say), become secrets generated on install, sealed, new for each install. Shared variables a service uses become questions. Unless they're secret, they default to their value here.
- **Left out:** services built from a repository (a template runs images), services that never ran in the environment (there's no digest to pin), and the node a service is pinned to. A service's private networks and TCP allowlist are left out too: an admin opens those again after installing. Volumes come empty.

Saving again with the same id replaces it, one version on. You can also download the result as a `tramline.json`, edit it, and upload it with `POST /templates`. Templates are checked against the same format as the gallery's: images pinned by digest, no host mounts, no privileges. A saved template can't take the id of one of Tramline's own.

The API has `GET /templates`, `POST /projects/:id/templates`, `POST /environments/:id/template` (with `save: true` to keep it), `POST /templates` and `DELETE /templates/:id`. The MCP server has `list_templates`, `add_template` and `save_environment_as_template`.
