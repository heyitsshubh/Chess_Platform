# GitHub Actions — Required Secrets

This file documents all secrets you need to configure in your GitHub repository
settings before the CI/CD workflows will work correctly.

Go to: **Repository → Settings → Secrets and variables → Actions → New repository secret**

---

## CI Workflow (`ci.yml`)

| Secret | Required | Description |
|--------|----------|-------------|
| `TURBO_TEAM` | Optional | Turborepo remote cache team slug (speeds up CI) |
| `TURBO_TOKEN` | Optional | Turborepo remote cache token |
| `RESEND_API_KEY` | Optional | Needed only for integration tests on `main` |

---

## CD Workflow (`cd.yml`)

| Secret | Required | Description |
|--------|----------|-------------|
| `GITHUB_TOKEN` | Auto | Provided automatically — used for GHCR push |
| `DEPLOY_HOST` | ✅ Yes | IP or hostname of your production server |
| `DEPLOY_USER` | ✅ Yes | SSH username (e.g. `ubuntu`, `root`) |
| `DEPLOY_SSH_KEY` | ✅ Yes | Private SSH key (PEM format, begins with `-----BEGIN`) |
| `DEPLOY_PATH` | ✅ Yes | Absolute path on server (e.g. `/opt/chess`) |
| `SLACK_WEBHOOK_URL` | Optional | Slack Incoming Webhook URL for deploy notifications |

---

## Mobile Workflow (`mobile.yml`)

| Secret | Required | Description |
|--------|----------|-------------|
| `EXPO_TOKEN` | ✅ Yes | Expo access token — get it from https://expo.dev/accounts/[user]/settings/access-tokens |
| `EXPO_ACCOUNT` | ✅ Yes | Your Expo username or organization slug |

### How to get EXPO_TOKEN
```bash
npx expo login
npx expo whoami   # confirm logged in
# Then visit: https://expo.dev/accounts/<username>/settings/access-tokens
# Click "Create Token" and copy the value
```

---

## Release Workflow (`release.yml`)

| Secret | Required | Description |
|--------|----------|-------------|
| `GITHUB_TOKEN` | Auto | Provided automatically — used by release-please |

---

## Production `.env` Files (on your server)

Create these in `$DEPLOY_PATH/docker/` (next to `docker-compose.prod.yml`) on your
production server. **Never commit them.** Variable names must match the Zod schemas in
`apps/*/src/config/env.ts`. A missing or invalid one makes the service exit at startup.

### `.env.auth`
```env
PORT=3001
SERVICE_NAME=auth-service
DATABASE_URL=postgresql://chess_admin:<password>@postgres:5432/chess_auth_db
REDIS_URL=redis://:<REDIS_PASSWORD>@redis:6379
JWT_ACCESS_SECRET=<min-32-char-secret>
JWT_REFRESH_SECRET=<different-min-32-char-secret>
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=7d
RESEND_API_KEY=re_<your-key>
RESEND_FROM_EMAIL=noreply@yourdomain.com
APP_URL=https://yourdomain.com
```
The gRPC server always listens on port `50051`.

### `.env.game`
```env
PORT=3002
SERVICE_NAME=game-service
DATABASE_URL=postgresql://chess_admin:<password>@postgres:5432/chess_game_db
REDIS_URL=redis://:<REDIS_PASSWORD>@redis:6379
JWT_ACCESS_SECRET=<same-value-as-auth>
```
`AUTH_SERVICE_GRPC_URL=auth-service:50051` is already set in `docker-compose.prod.yml`.

### Database migrations
The runtime images don't include the Prisma CLI. Apply migrations from a checkout
(or CI) with network access to the database:
```bash
DATABASE_URL=postgresql://…/chess_auth_db pnpm --filter @chess/auth-service exec prisma migrate deploy
DATABASE_URL=postgresql://…/chess_game_db pnpm --filter @chess/game-service exec prisma migrate deploy
```

### `.env` (compose variables for docker-compose.prod.yml)
```env
POSTGRES_PASSWORD=<strong-password>
POSTGRES_USER=chess_admin
REDIS_PASSWORD=<strong-password>
GHCR_OWNER=heyitsshubh
```
