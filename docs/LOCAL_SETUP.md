# Local Development Setup

## Prerequisites
- Node.js v18+
- Docker (for Redis and Postgres)
- Stellar CLI (optional, for local network)

## 1. Environment Variables
Copy the `.env.example` file in both `frontend` and `backend` directories.

```bash
cd backend
cp .env.example .env
cd ../frontend
cp .env.example .env
```

**Key Variables:**
- `DATABASE_URL`: Postgres connection string (e.g., Neon or local Docker)
- `REDIS_URL`: Redis connection string (e.g., `redis://localhost:6379`)
- `AUTOPILOT_SECRET_KEY`: The engine hot wallet secret key.

## 2. Funding the Engine Account
To run automations on Testnet, your engine account needs XLM.
1. Generate a keypair using `npx tsx src/scripts/genKeypair.ts` in the `backend`.
2. Go to the [Stellar Laboratory](https://laboratory.stellar.org/#account-creator?network=test) and fund the public key.
3. Put the secret key into `AUTOPILOT_SECRET_KEY`.

## 3. Database setup
Run the Prisma migrations to set up your tables:
```bash
cd frontend
npx prisma db push
```

## 4. Run the Apps
Start the backend (runs the API, BullMQ workers, and Horizon SSE stream):
```bash
cd backend
npm install
npm run dev
```

Start the frontend:
```bash
cd frontend
npm install
npm run dev
```

## Troubleshooting
- **Redis not connected?** Ensure Docker is running `redis-server`. The backend will gracefully fall back to direct-processing, but cron jobs and retries will fail.
- **Engine account unfunded?** Transactions will fail with `tx_bad_seq` or `op_underfunded`. Fund the engine via Friendbot.

## 5. Self-Hosted Open-Source Docker Compose Stack
For an always-on, zero-SaaS stack (Postgres 16, PgBouncer, Valkey 8, Caddy, decoupled API, and Worker) runnable locally or on $0/month Always-Free cloud compute (e.g., Oracle Cloud Ampere ARM or any VPS with Coolify/Dokploy):

```bash
cp .env.docker.example .env.docker
# Edit .env.docker with strong secrets (JWT_SECRET, POSTGRES_PASSWORD, Stellar keys, etc.)
docker compose --env-file .env.docker up -d --build
```

### Services
- **`postgres`** (`postgres:16-alpine`): Primary database with named volume `postgres_data`.
- **`pgbouncer`** (`edoburu/pgbouncer`): Transaction connection pooling in front of Postgres.
- **`valkey`** (`valkey/valkey:8-alpine`): BSD-licensed open-source Redis replacement with AOF persistence.
- **`autopilot-api`**: Fastify HTTP API (`EMBEDDED_WORKER=false`), scaled independently via `--scale autopilot-api=2`.
- **`autopilot-worker`**: Standalone BullMQ / Horizon SSE / Soroban event / cron worker (`node dist/worker.js`).
- **`caddy`** (`caddy:2-alpine`): Reverse proxy with automatic HTTPS/TLS via `infra/Caddyfile`.

### Optional Monitoring Profile
Start Prometheus and Uptime Kuma alongside the stack:
```bash
docker compose --env-file .env.docker --profile monitoring up -d
```

### Free-Tier Cloud Deployment Notes
1. Provision an Always-Free ARM/AMD VM (e.g., Oracle Cloud Ampere) and open ports `80` and `443`.
2. Point your DNS `A` record to the VM's public IP and set `API_DOMAIN=api.yourdomain.com` in `.env.docker`.
3. Set `FRONTEND_URL=https://your-frontend-domain` and run `docker compose --env-file .env.docker up -d --build`. Caddy automatically obtains and renews TLS certificates.
