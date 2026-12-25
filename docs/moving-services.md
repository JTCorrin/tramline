# Move services between nodes

Install admins can move services from one node to another, for instance off a small machine that keeps running out of memory. On **Nodes**, open a node and click **Move services**: pick a node to move to and the services to move, and it shows each one's data, about how long it'd be down, and anything in the way, such as the target's free memory, disk or GPUs. From the API, ask the same with a dry run (`POST /api/v1/nodes/<from>/move` with `{"to": "<node>", "dryRun": true}`, or the MCP tool `move_services`). Without `services`, everything on the node moves. Afterwards the services are pinned to the new node.

- **Services without data** move with no downtime: the new deployment starts on the target before the old one stops, and pulls its image from the registry.
- **Services with data** (a volume, such as a database) are stopped while their data is copied straight from one node to the other over the mesh, about a minute per 2 GB; it never passes through Tramline. The copy is checked at both ends before the service starts on the new node.
- **If anything goes wrong**, the service starts again where it was, from its data there, which nothing changed. The old node keeps its copy of the data for a day after a move, then deletes it.
- **Draining** a node can also move what draining alone leaves behind (services with data, and pinned ones) to a node you choose: turn on **Also move services with data** when you drain, or `POST /api/v1/nodes/<id>/drain` with `{"moveTo": "<node>"}`.

The node shows its moves and how far each copy has got (`GET /api/v1/nodes/<id>/moves`, MCP `list_moves`).
