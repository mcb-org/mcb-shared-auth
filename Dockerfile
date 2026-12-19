# syntax=docker/dockerfile:1

# Build from this repository's root: docker build -t mcb-user-client .
ARG PORT=8082


FROM node:20-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .
# Generating the client reads DATABASE_URL from prisma.config.ts but never
# connects. A throwaway value is scoped to this one command so no credential is
# baked into an image layer.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build pnpm exec prisma generate
RUN pnpm build


FROM node:20-alpine AS runtime
ARG PORT
WORKDIR /app
ENV NODE_ENV=production \
    PORT=${PORT}

RUN apk add --no-cache tini \
  && addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 appuser

WORKDIR /app
COPY --from=build --chown=appuser:nodejs /app/package.json ./package.json
COPY --from=build --chown=appuser:nodejs /app/node_modules ./node_modules
COPY --from=build --chown=appuser:nodejs /app/dist ./dist
COPY --from=build --chown=appuser:nodejs /app/public ./public
# Needed only for `prisma migrate deploy`.
COPY --from=build --chown=appuser:nodejs /app/prisma ./prisma
COPY --from=build --chown=appuser:nodejs /app/prisma.config.ts ./prisma.config.ts
COPY --chown=appuser:nodejs --chmod=755 scripts/docker-entrypoint.sh ./docker-entrypoint.sh

RUN mkdir -p logs && chown -R appuser:nodejs logs

USER appuser

EXPOSE ${PORT}

# /ready also checks the database, so a container that cannot reach its
# database is reported unhealthy instead of quietly failing every request.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini reaps zombies and forwards signals, so SIGTERM reaches node and the
# graceful-shutdown handler runs.
ENTRYPOINT ["/sbin/tini", "--", "./docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]
