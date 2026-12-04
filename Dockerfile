# syntax=docker/dockerfile:1.7
# Moooni all-in-one image. The role(s) a container runs are chosen with MOOONI_ROLES.

ARG NODE_VERSION=26-alpine

FROM node:${NODE_VERSION} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN npm install -g pnpm@11.9.0 && npm cache clean --force
WORKDIR /app

# ---- dependency layer (cached unless manifests change) ----
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/ingestion/package.json apps/ingestion/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/api-client/package.json packages/api-client/
COPY packages/database/package.json packages/database/prisma.config.ts packages/database/
COPY packages/database/prisma packages/database/prisma
COPY packages/notifications/package.json packages/notifications/
COPY packages/queue/package.json packages/queue/
COPY packages/shared/package.json packages/shared/
COPY packages/telemetry-schema/package.json packages/telemetry-schema/
COPY packages/telemetry-storage/package.json packages/telemetry-storage/
COPY packages/uptime/package.json packages/uptime/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

# ---- web build ----
FROM deps AS web
COPY tsconfig.base.json ./
COPY packages/api-client packages/api-client
COPY apps/web apps/web
RUN pnpm --filter @moooni/web exec vite build

# ---- production dependencies only ----
FROM base AS prod-deps
COPY --from=deps /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=deps /app/apps apps
COPY --from=deps /app/packages packages
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod --filter '@moooni/api...' \
 && cd packages/database && npx prisma generate

# ---- runtime ----
FROM node:${NODE_VERSION} AS runtime
ENV NODE_ENV=production PORT=3000 WEB_DIST_DIR=/app/apps/web/dist MIGRATE_ON_START=true
WORKDIR /app
RUN apk add --no-cache tini
COPY --from=prod-deps --chown=node:node /app /app
COPY --chown=node:node tsconfig.base.json package.json ./
COPY --chown=node:node packages packages
COPY --chown=node:node apps/api/src apps/api/src
COPY --chown=node:node apps/ingestion/src apps/ingestion/src
COPY --chown=node:node apps/worker/src apps/worker/src
COPY --from=prod-deps --chown=node:node /app/packages/database/src/generated packages/database/src/generated
COPY --from=web --chown=node:node /app/apps/web/dist apps/web/dist
# Persistent data (source maps); mount a volume at /data.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000 3001 3002
# Port by role: api (3000, also co-hosted roles), ingestion-only (3001), worker-only (3002).
HEALTHCHECK --interval=15s --timeout=3s --start-period=40s --retries=3 \
  CMD node -e "const r=process.env.MOOONI_ROLES||'';const p=r==='ingestion'?process.env.INGESTION_PORT||3001:r==='worker'?process.env.WORKER_HEALTH_PORT||3002:process.env.PORT||3000;fetch('http://127.0.0.1:'+p+'/ready').then(x=>process.exit(x.ok?0:1)).catch(()=>process.exit(1))" || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/api/src/main.ts"]
