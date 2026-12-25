# AI agents and the MCP server

Tramline ships an [MCP](https://modelcontextprotocol.io) server, so Claude, Cursor and other agents can inspect your projects, read logs and deploy. Each agent's access is limited to the scopes of its token, and everything it does is recorded in the audit log.

```bash
claude mcp add tramline --transport http https://tramline.example.com/mcp \
  --header "Authorization: Bearer tl_…"
```

- **What agents can do:** read projects, environments, the canvas, a service's full config and its variables (sealed values stay hidden), deployments and logs. They stage services, config and variables, review and deploy them, redeploy or roll back, manage custom domains, add templates, add self-hosted buckets and read their status (`get_bucket`), browse a bucket's objects, upload small ones and delete them (`list_bucket_objects`, `upload_bucket_object`, `delete_bucket_objects`; writing needs the deploy scope), and delete services (a bucket with objects only when told its name). For backups they list a service's volumes and backups (`list_backups`), back up now (`back_up_now`), run a restore drill (`verify_backup`), set the schedule and retention (`set_backup_schedule`), and restore (`restore_backup`; the agent must name the service to confirm, after asking you). For nodes they list the sizes a machine could move to (`list_node_sizes`), restart or resize it (`restart_node`, `resize_node`), cordon a node or make it a build machine (`update_node`), drain it (`drain_node`) and move services between nodes (`move_services`, `list_moves`). Those need a token with the `admin` scope. Adding and removing nodes needs a person signed in.
- **What needs which scope:** staging needs `write`. Deploying, redeploying, restoring a backup, and deleting a service or a domain need `deploy`. Changing, draining, restarting and resizing nodes, and moving services between them, need `admin`. Publishing a domain through the Cloudflare tunnel needs an install admin signed in to Tramline: tokens can only add domains that point at a node directly.
- **The `admin` scope:** nodes belong to the whole install, not one organization, so only install admins can create a token with `admin`. It must expire within 90 days, and stops working as soon as its creator is no longer an install admin. It covers only the node actions above: adding or removing nodes, compute accounts, public access and updating Tramline still need a person signed in, and GitHub Actions can't be given it.
- **Connecting:** the server is stateless Streamable HTTP. It answers POST, and GET with 405, since it pushes nothing.

![Creating a scoped API token](images/api-tokens.png)
