# Jotbury: the API and the built web app in one image. The same image runs the one-shot database migration
# (docker-compose.yml). No secret is read or stored while building.
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

FROM ${NODE_IMAGE} AS base
ENV CHECKPOINT_DISABLE=1 PRISMA_HIDE_UPDATE_MESSAGE=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# Prisma's engines need OpenSSL.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS manifests
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

# Server dependencies (native modules are fetched for the platform being built: arm64 or amd64).
FROM manifests AS api
RUN pnpm install --frozen-lockfile --filter '@jotbury/api...'
COPY packages/shared packages/shared
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/prisma apps/api/prisma
COPY apps/api/scripts apps/api/scripts
COPY apps/api/src apps/api/src
RUN pnpm --filter @jotbury/api exec prisma generate

# The web app, built to static files. Only the result is copied into the final image.
FROM manifests AS web
RUN pnpm install --frozen-lockfile --filter '@jotbury/web...'
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm --filter @jotbury/web build

FROM base AS runtime
COPY --from=api /app /app
COPY --from=web /app/apps/web/dist /app/apps/web/dist
COPY docker /app/docker
COPY LICENSE.md TRADEMARK.md THIRD_PARTY_NOTICES.md /app/
COPY apps/web/src/spell/LICENSE-dictionary-en.txt /app/
# Owned by the app user so that new named volumes mounted here are writable.
RUN install -d -o node -g node -m 0750 /data /data/images /data/files /data/import

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 \
    IMAGE_DIR=/data/images FILE_DIR=/data/files WEB_DIST=/app/apps/web/dist \
    NODE_OPTIONS="--import /app/docker/env.mjs"
USER node
WORKDIR /app/apps/api
EXPOSE 3000
# A share link that does not exist: the answer is 404 only when the server can ask the database.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/api/share/healthcheck',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.status===404?0:1),()=>process.exit(1))"]
CMD ["node", "src/server.ts"]
