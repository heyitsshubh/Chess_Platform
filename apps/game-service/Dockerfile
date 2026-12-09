# =============================================================
# Game Service — Multi-stage Dockerfile (build context: repo root)
#
# Stage 1 (deps):    install ALL deps for building
# Stage 2 (builder): prisma generate + compile TypeScript → dist/
# Stage 3 (runner):  production deps + built output only
# =============================================================

# ---- Stage 1: Install all dependencies ----
FROM node:20-alpine AS deps
# Prisma's query engine needs OpenSSL to detect the right binary on Alpine
RUN apk add --no-cache openssl && npm install -g pnpm@9
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared-config/package.json   ./packages/shared-config/
COPY packages/shared-errors/package.json   ./packages/shared-errors/
COPY packages/shared-logger/package.json   ./packages/shared-logger/
COPY packages/shared-grpc/package.json     ./packages/shared-grpc/
COPY packages/chess-engine/package.json    ./packages/chess-engine/
COPY apps/game-service/package.json        ./apps/game-service/

RUN pnpm install --frozen-lockfile --filter @chess/game-service...

# ---- Stage 2: Build ----
FROM deps AS builder
COPY packages/shared-config/  ./packages/shared-config/
COPY packages/shared-errors/  ./packages/shared-errors/
COPY packages/shared-logger/  ./packages/shared-logger/
COPY packages/shared-grpc/    ./packages/shared-grpc/
COPY packages/chess-engine/   ./packages/chess-engine/
COPY apps/game-service/       ./apps/game-service/

RUN pnpm --filter @chess/errors  build
RUN pnpm --filter @chess/logger  build
RUN pnpm --filter @chess/engine  build
RUN pnpm --filter @chess/game-service exec prisma generate
# build also copies src/generated → dist/generated (the compiled code requires it there)
RUN pnpm --filter @chess/game-service build

# ---- Stage 3: Runtime ----
FROM node:20-alpine AS runner
RUN apk add --no-cache openssl && npm install -g pnpm@9

ENV NODE_ENV=production
# @chess/logger tags every log line with this
ENV SERVICE_NAME=game-service
WORKDIR /app

# Workspace scaffolding
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared-config/package.json   ./packages/shared-config/
COPY packages/shared-errors/package.json   ./packages/shared-errors/
COPY packages/shared-logger/package.json   ./packages/shared-logger/
COPY packages/shared-grpc/package.json     ./packages/shared-grpc/
COPY packages/chess-engine/package.json    ./packages/chess-engine/
COPY apps/game-service/package.json        ./apps/game-service/

# --ignore-scripts: the root "prepare: husky" would fail (husky is a devDependency)
# and the Prisma engine already ships in dist/generated.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --filter @chess/game-service...

# Copy built artifacts from builder
COPY --from=builder /app/packages/shared-errors/dist  ./packages/shared-errors/dist
COPY --from=builder /app/packages/shared-logger/dist  ./packages/shared-logger/dist
# @chess/grpc is plain JS with no build step: ship its sources + proto
COPY packages/shared-grpc/index.js packages/shared-grpc/index.d.ts ./packages/shared-grpc/
COPY packages/shared-grpc/proto                       ./packages/shared-grpc/proto
COPY --from=builder /app/packages/chess-engine/dist   ./packages/chess-engine/dist
COPY --from=builder /app/apps/game-service/dist       ./apps/game-service/dist
COPY --from=builder /app/apps/game-service/prisma     ./apps/game-service/prisma

EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:3002/game/health || exit 1

USER node

CMD ["node", "apps/game-service/dist/index.js"]
