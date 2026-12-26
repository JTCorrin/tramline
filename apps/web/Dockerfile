# The Tramline control plane (@tramline/web). Build from the repository root:
#   docker build -f apps/web/Dockerfile -t tramline .

# The server bundle is JavaScript, the same for every platform, so it's built on the
# builder's own: under QEMU, building it for arm64 is slow and often crashes.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
RUN corepack enable
WORKDIR /src

# Copy workspace manifests first so dependency installation caches across source edits.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/client/package.json packages/client/
COPY packages/mcp/package.json packages/mcp/
COPY packages/adapter-sdk/package.json packages/adapter-sdk/
COPY packages/adapters/aws/package.json packages/adapters/aws/
COPY packages/adapters/azure/package.json packages/adapters/azure/
COPY packages/adapters/digitalocean/package.json packages/adapters/digitalocean/
COPY packages/adapters/gcp/package.json packages/adapters/gcp/
COPY packages/adapters/hetzner/package.json packages/adapters/hetzner/
COPY packages/adapters/lambda/package.json packages/adapters/lambda/
COPY packages/adapters/lightsail/package.json packages/adapters/lightsail/
COPY packages/adapters/linode/package.json packages/adapters/linode/
COPY packages/adapters/manual/package.json packages/adapters/manual/
COPY packages/adapters/proxmox/package.json packages/adapters/proxmox/
COPY packages/adapters/vultr/package.json packages/adapters/vultr/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @tramline/web...

# Build the SvelteKit adapter-node server bundle. SvelteKit validates env schemas while
# analysing routes; the placeholder is scoped to this build step and never baked into the
# bundle or runtime environment.
COPY packages packages
COPY apps/web apps/web
# the documentation is built in, and served at /docs
COPY docs docs
COPY SECURITY.md ./
RUN TRAMLINE_SECRET_KEY=build-time-placeholder-not-used-at-runtime pnpm --filter @tramline/web build

# Prod-only node_modules, also made on the builder's own platform: Node under QEMU can crash
# and leave the build hanging. The one native module the server loads, better-sqlite3, carries
# prebuilt binaries for every platform, which the last stage checks.
FROM --platform=$BUILDPLATFORM node:24-alpine AS dependencies
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages packages
COPY apps/web apps/web
RUN pnpm --filter @tramline/web --prod deploy --legacy /prod

FROM node:24-alpine
RUN apk add --no-cache tini \
	&& mkdir -p /data \
	&& chown node:node /data
WORKDIR /app

COPY --from=dependencies --chown=node:node /prod/node_modules ./node_modules
COPY --from=dependencies --chown=node:node /prod/package.json ./package.json
ARG TARGETARCH
RUN test -f "node_modules/better-sqlite3/prebuilds/linuxmusl-$(echo "$TARGETARCH" | sed s/amd64/x64/).node"
COPY --from=build --chown=node:node /src/apps/web/server.js ./server.js
COPY --from=build --chown=node:node /src/apps/web/client-ip.js ./client-ip.js
COPY --from=build --chown=node:node /src/apps/web/build ./build
COPY --from=build --chown=node:node /src/apps/web/drizzle ./drizzle

ARG VERSION=
ENV NODE_ENV=production \
	HOST=0.0.0.0 \
	PORT=3000 \
	TRAMLINE_VERSION=$VERSION \
	TRAMLINE_DATA_DIR=/data \
	TRAMLINE_DATABASE_PATH=/data/tramline.db

USER node
EXPOSE 3000
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
	CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--", "node", "server.js"]
