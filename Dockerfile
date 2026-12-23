# ── Stage 1: Build ──────────────────────────────────────────────
FROM node:22-alpine AS builder
WORKDIR /app

# pnpm via corepack (pinned to match packageManager field)
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Copy workspace config + lockfile first (cache layer for deps)
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json turbo.json tsconfig.json ./
COPY packages/api/package.json packages/api/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY apps/ops/package.json apps/ops/

# Install ALL deps (need devDependencies for build)
# Mount pnpm store cache to avoid re-downloading packages across builds
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

# Copy source code for backend packages only
COPY packages/shared/ packages/shared/
COPY packages/db/ packages/db/
COPY packages/api/ packages/api/

# Build the API (tsup bundles server.ts + pdf-worker via tsup.config.ts)
RUN pnpm --filter @hisaabo/api build

# Operator dashboard (/ops): static React app served by the API from
# dist/ops-public under a strict CSP. See docs/architecture/queue.md §9.
COPY apps/ops/ apps/ops/
RUN pnpm --filter @hisaabo/ops build && \
    cp -r apps/ops/dist packages/api/dist/ops-public

# Bundle the migration runner into a standalone JS file (no tsx needed at runtime).
# External: node_modules (resolved at runtime), built-ins handled by node.
# Output goes to packages/db/dist/migrate.mjs alongside the migration SQL dirs.
# Entry is migrate-cli.ts (thin wrapper) — migrate.ts itself has no top-level
# side effects so importing it from application code does NOT run migrations.
RUN pnpm --filter @hisaabo/db exec esbuild src/migrate-cli.ts \
      --bundle --platform=node --format=esm \
      --target=node22 \
      --outfile=dist/migrate.mjs \
      --external:postgres --external:drizzle-orm --external:dotenv --external:pg-boss

# Guard: fail the build if the bundle inlined a CommonJS dependency. A CJS dep
# (e.g. pg-boss) bundled into ESM output makes esbuild emit a `__require` shim
# that throws "Dynamic require of ..." at runtime. migrate.ts treats the lazy
# installQueueSchema() failure as non-fatal, so the pgboss job-queue schema
# would silently never be installed. Add the offending package to --external.
RUN if grep -q 'Dynamic require of' packages/db/dist/migrate.mjs; then \
      echo "FATAL: migrate.mjs bundles a CommonJS dependency; add it to --external" >&2; exit 1; \
    fi

# ── Stage 2: Production dependencies ───────────────────────────
# Installed in their own stage so pnpm/corepack never enter a runtime layer
# (deleting them in a later layer would leave their bytes in the image).
FROM node:22-alpine AS deps
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY packages/api/package.json packages/api/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/

# Production deps only (no tsup, vitest, etc.). argon2 builds its native addon here,
# on the same base image as the runtime.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod

# @trpc/server declares `typescript` as a required peer, so pnpm installs the whole
# compiler (~23 MB). It is a type-level peer only: nothing imports it at runtime
# (the build-time smoke test below proves the server still loads without it).
RUN rm -rf node_modules/.pnpm/typescript@* \
           node_modules/.pnpm/node_modules/typescript \
           node_modules/.pnpm/*/node_modules/typescript

# ── Stage 3: Production runtime ────────────────────────────────
FROM node:22-alpine AS runtime

# The Node base image lags behind Alpine's busybox security fixes.
RUN apk upgrade --no-cache busybox busybox-binsh ssl_client
WORKDIR /app

# Workspace scaffolding + production node_modules (symlinks preserved)
COPY --from=deps /app/ ./

# -- API package: built output + fonts
COPY --from=builder /app/packages/api/package.json packages/api/
COPY --from=builder /app/packages/api/dist/ packages/api/dist/
COPY packages/api/fonts/ packages/api/fonts/

# -- DB package: compiled migration runner + migration SQL files
COPY packages/db/package.json packages/db/
COPY --from=builder /app/packages/db/dist/migrate.mjs packages/db/dist/
COPY packages/db/drizzle/ packages/db/drizzle/
COPY packages/db/drizzle-control/ packages/db/drizzle-control/
COPY packages/db/drizzle-tenant/ packages/db/drizzle-tenant/

# npm/corepack are build-time only: the base image's global copies carry unfixable CVEs
# and the runtime only needs `node` (this removes them from the scanned filesystem; the
# bytes stay in the base layer).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/pnpm /usr/local/bin/pnpx \
           /root/.cache /root/.local/share/pnpm /root/.npm \
           "${COREPACK_HOME:-/nonexistent}" \
    && for b in npm npx pnpm pnpx corepack; do ! command -v "$b" >/dev/null || { echo "FATAL: $b still present" >&2; exit 1; }; done

# ── Guard: no build tooling in the runtime image ──────────────
# esbuild/drizzle-kit/tsx ship Go/native binaries that Trivy flags and that the
# runtime never needs (migrations run from the pre-bundled dist/migrate.mjs).
# They are devDependencies of @hisaabo/db; fail the build if they sneak back in.
RUN if find /app -path '*/node_modules/*' \( -name esbuild -o -name '@esbuild' -o -name tsx -o -name drizzle-kit -o -name typescript \) | grep -q .; then \
      echo "FATAL: build tooling (esbuild/tsx/drizzle-kit/typescript) present in runtime image" >&2; exit 1; \
    fi

# ── Smoke test: catch module resolution errors at build time ──
# This would have caught the control-schema.js error before deployment.
RUN node --check packages/api/dist/server.js && \
    node -e "import('file:///app/packages/api/dist/server.js').catch(e => { \
      if (e.code === 'ERR_MODULE_NOT_FOUND') { console.error('FATAL:', e.message); process.exit(1); } \
    })"

# Copy entrypoint
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

# Persistent object storage (item images, STORAGE_DRIVER=local). The API runs as
# the unprivileged `node` user (uid 1000); this is the only path it needs to
# write besides the OS temp dir. Mount a volume at /storage to persist it.
RUN mkdir -p /storage/objects && chown -R node:node /storage
VOLUME ["/storage"]

# Release builds pass VERSION (X.Y.Z, no leading v) and GIT_SHA (full commit);
# see .github/workflows/release.yml. They also surface at runtime as
# HISAABO_VERSION / HISAABO_COMMIT (packages/api/src/lib/build-info.ts).
ARG VERSION=dev
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="Hisaabo API"
LABEL org.opencontainers.image.description="Invoicing and business management API"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.revision="${GIT_SHA}"
LABEL org.opencontainers.image.source="https://github.com/hisaabo/hisaabo"

EXPOSE 3000

ENV NODE_ENV=production
ENV PORT=3000
ENV HISAABO_VERSION=${VERSION}
ENV HISAABO_COMMIT=${GIT_SHA}
ENV STORAGE_LOCAL_DIR=/storage/objects

# Drop root: application code under /app stays root-owned and read-only to it.
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider "http://localhost:3000/health?deep=true" || exit 1

ENTRYPOINT ["/app/docker-entrypoint.sh"]
