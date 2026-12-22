# AutoPilot Testing & Load Benchmarking Guide

This guide covers running unit tests, seeding the 1,000-wallet benchmark dataset, executing the `k6` load test suite against the local stack, and interpreting SLA metrics before Month 2 expansion.

---

## 1. Unit & Integration Tests

```bash
cd backend
npm test
```

For Soroban smart contracts:

```bash
cd contracts
cargo test
```

---

## 2. 1,000-User Load Testing Suite (`k6`)

### Prerequisites
- [Grafana k6](https://k6.io/docs/get-started/installation/) installed locally
- Running AutoPilot stack (Postgres 16 / PgBouncer, Valkey/Redis, `autopilot-api`, `autopilot-worker`)
- `backend/.env` configured with `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, and `ENGINE_SECRET`

### Step 1: Seed 1,000 Active Wallets

Populates Postgres idempotently with 1,000 active `User`, `Rule`, `Vault`, and `Goal` records and writes pre-signed JWT session cookies to `tests/load/seeded-users.json` (git-ignored):

```bash
make load-seed
```

To generate deterministic session credentials without touching Postgres:

```bash
cd backend && SKIP_DB_SEED=true npm run seed:load
```

### Step 2: Run the `k6` Load Suite (200 Concurrent VUs)

```bash
k6 run tests/load/k6-1000-users.js
```

Or via `Makefile`:

```bash
make load-test
```

#### Configurable Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `BASE_URL` | `http://localhost:3001` | Target AutoPilot API base URL |
| `K6_VUS` | `200` | Peak concurrent virtual users |
| `K6_RAMP` | `15s` | Ramp-up duration to `K6_VUS` |
| `K6_DURATION` | `60s` | Sustained load duration at `K6_VUS` |
| `K6_BURST_ITERATIONS` | `100` | Payment-burst iterations against `POST /api/autopilot/monitor` |
| `ENABLE_PAYMENT_BURST` | `true` | Toggle the `payment_burst` scenario |
| `JWT_SECRET` | `super-secret-key-for-dev` | Fallback JWT signing key when `seeded-users.json` is absent |
| `ENGINE_SECRET` | `JWT_SECRET` | Secret sent in `x-engine-secret` for payment-burst calls |

#### Quick Smoke Run

```bash
K6_VUS=20 K6_RAMP=5s K6_DURATION=10s K6_BURST_ITERATIONS=20 k6 run tests/load/k6-1000-users.js
```

Non-blocking CI smoke check (validates script structure and optional `/health/live` probe):

```bash
make load-smoke
```

### Step 3: Verify BullMQ Payment Burst & `limitGuard` Idempotency

Runs concurrent `claimPayment` + `checkSpendingLimit` reservations (including intentional duplicate payment IDs) and verifies zero double-executed transactions in Postgres:

```bash
make load-burst
```

---

## 3. SLA Thresholds & Benchmark Interpretation

The `k6` suite enforces the following pass/fail thresholds in `tests/load/k6-1000-users.js`:

| Metric | SLA Threshold | What It Measures |
| --- | --- | --- |
| `http_req_failed` | `< 0.01` (`< 1%`) | Overall HTTP 5xx/4xx/network error rate across all 200 VUs |
| `http_req_duration` | `p(95) < 300ms` | 95th-percentile latency across `/api/account`, `/api/rules`, `/api/transactions`, `/api/goals`, `/api/vault`, and `/api/autopilot/status` |
| `double_executed_transactions` | `== 0` | Duplicate transaction hashes or duplicate payment executions under concurrent bursts |

### Diagnosing Bottlenecks

1. **`p(95) >= 300ms` on `/api/account`, `/api/rules`, `/api/transactions`, or `/api/goals`**:
   - Check PgBouncer pool sizing (`MAX_CLIENT_CONN`, `DEFAULT_POOL_SIZE`) and confirm composite pagination indexes are applied (`npm run migrate:pagination`).
2. **`p(95) >= 300ms` on `/api/autopilot/status` or `/api/vault/:type/balance`**:
   - Confirm Valkey/Redis balance caching is active and public Horizon RPC is not throttling uncached reads.
3. **`http_req_failed >= 1%` due to `429 Too Many Requests`**:
   - Ensure load-test rate-limit budgets (`RATE_LIMIT_GLOBAL_MAX`, `RATE_LIMIT_AUTH_MAX`, `RATE_LIMIT_CHAT_MAX`) match your test harness IP/wallet distribution.
4. **Worker backlog growth under payment bursts**:
   - Inspect `autopilot_queue_jobs` on `GET /metrics` and check `worker:heartbeat` freshness on `GET /health/ready`.

### Benchmark Run Log Template

Record measured results from `tests/load/summary.json` for your deployment environment before Month 2 sign-off:

| Environment | API Replicas / Worker Replicas | Seeded Wallets | Peak VUs | `http_req_failed` | `p(95)` Latency | Double Executions | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Local Docker Compose | 1 API / 1 Worker | 1,000 | 200 | _record from `summary.json`_ | _record from `summary.json`_ | _must be 0_ | Pending run |
