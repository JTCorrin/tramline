# The Tramline agent, for machines enrolled as nodes. Build from the repository root:
#   docker build -f apps/agent/Dockerfile -t tramline-agent .
# The bundle is JavaScript, the same for every platform, so it's built on the builder's own:
# Node under QEMU can crash and leave the build hanging.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/agent/package.json apps/agent/
RUN pnpm install --frozen-lockfile --filter @tramline/agent...
COPY packages/contracts packages/contracts
COPY apps/agent apps/agent
RUN pnpm --filter @tramline/agent bundle

FROM node:24-alpine
# tini forwards signals, so the agent shuts down cleanly on `docker stop`; the same
# image runs each node's mesh container (`mesh`), which needs ip and wg, and its
# firewall container (`firewall`), which needs iptables in whichever flavour Docker uses
# GNU tar copies volumes between nodes with their owners' numeric IDs (transfer.ts)
RUN apk add --no-cache tini iproute2 wireguard-tools-wg iptables iptables-legacy tar \
	&& mkdir -p /etc/tramline
COPY --from=build /src/apps/agent/dist/agent.mjs /opt/tramline/agent.mjs
# the commit it was built from, which the Nodes page shows (CI passes it; else 0.1.0)
ARG VERSION=
ENV NODE_ENV=production \
	TRAMLINE_AGENT_VERSION=$VERSION \
	TRAMLINE_AGENT_STATE_DIR=/var/lib/tramline
VOLUME /var/lib/tramline
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
	CMD sh -c 'tr "\0" " " < /proc/1/cmdline | grep -qE "agent\.mjs (proxy|mesh|firewall|sshwatch|update|relay|transfer-idle)" && exit 0; node -e "fetch(\"http://127.0.0.1:\" + (process.env.TRAMLINE_AGENT_HEALTH_PORT || 7171)).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"'
ENTRYPOINT ["/sbin/tini", "--", "node", "/opt/tramline/agent.mjs"]
