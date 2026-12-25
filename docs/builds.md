# Builds

## Run something before each deploy

A service's **Pre-deploy command** (**Settings → Deploy**) runs once for each deploy, before any of its replicas start: database migrations are the usual one. For example, with Supabase's CLI and `DATABASE_URL` set as a variable:

```sh
npx supabase db push --db-url "$DATABASE_URL" --yes
```

- **It runs in the new version:** the image just built or pulled, with the service's variables, on its private network, in a shell as a start command does. It doesn't get the service's volume, which the version still running may be using.
- **The deploy goes ahead only if it exits 0.** If it fails, or runs for more than 30 minutes, nothing is deployed and the version before keeps running, even for a service with a volume, which keeps serving until the command has succeeded. Its output is in the deploy's logs.
- **Once per deploy, one deploy at a time:** however many replicas the service has, and while one deploy's command runs, a newer deploy of the service waits for it, so two versions' migrations never run together.

## Memory

A build runs on the node its service will run on, with the memory that node has left: what's free once the system and the services' memory requests or limits have their share, up to 4 GB (`TRAMLINE_BUILD_MEMORY_MB` on an agent lowers that). While it builds, that memory is held, so other work that needs memory goes elsewhere and a second build waits its turn. A build that runs out says so in its deployment; build on a node with more memory free, or make the build use less (for Node, `NODE_OPTIONS=--max-old-space-size=1024`).

## The image registry

With two or more nodes, Tramline keeps the images it builds in a registry on one of them, so any node can run a service without building it again: draining a node, pinning a service elsewhere or spreading its replicas just pulls the image. It's picked for you (the node next to Tramline, if it's in the mesh) and shown as **Registry** on its node; **Settings → Image registry** on another node moves it there, starting empty, so a service whose image was only in the old one builds once more the next time it moves.

Each node signs in to it with its own password, which Tramline makes and keeps encrypted. Any node can pull the install's images, but a node can only push the images it's building. It isn't backed up, since every image in it can be built again, and once a day it removes images no deployment in each service's last 50 can roll back to.

## Build machines

Each node's **Settings → Builds** says what it does with builds from source:

- **Builds its services** (the default): it builds what runs on it.
- **Build machine**: it builds every service and runs nothing else. The image goes through the image registry to whichever node runs it, and the deployments list says where it was built.
- **Never builds**: its services are built on another node and pulled, so a build never competes with them for memory. Good for a small machine. A node that builds but has no memory left for a build gets the same treatment.

A node pool can be made of build machines (**Build machines** when you create it): it adds a machine when builds are waiting and removes it once idle. Build machines need the image registry, so at least two nodes in the mesh.
