<div align="center">
  <img src="frontend/public/logo.png" alt="AutoPilot Logo" width="132" />
  <h1>AutoPilot</h1>
  <p><strong>AI-Powered Non-Custodial Financial Automation on the Stellar Network</strong></p>

  <p>
    <a href="https://github.com/thisisouvik/autopilot/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat" alt="MIT License" /></a>
    <a href="https://github.com/thisisouvik/autopilot/actions/workflows/ci.yml"><img src="https://github.com/thisisouvik/autopilot/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/thisisouvik/autopilot/actions/workflows/security-audit.yml"><img src="https://github.com/thisisouvik/autopilot/actions/workflows/security-audit.yml/badge.svg" alt="Security Audit" /></a>
    <a href="https://github.com/thisisouvik/autopilot/actions/workflows/security.yml"><img src="https://github.com/thisisouvik/autopilot/actions/workflows/security.yml/badge.svg" alt="CodeQL" /></a>
    <a href="https://github.com/thisisouvik/autopilot/issues"><img src="https://img.shields.io/github/issues/thisisouvik/autopilot?style=flat&color=f97316" alt="Open Issues" /></a>
    <a href="https://github.com/thisisouvik/autopilot/pulls"><img src="https://img.shields.io/github/issues-pr/thisisouvik/autopilot?style=flat&color=6366f1" alt="Open Pull Requests" /></a>
    <a href="https://github.com/thisisouvik/autopilot/stargazers"><img src="https://img.shields.io/github/stars/thisisouvik/autopilot?style=flat&color=eab308" alt="GitHub Stars" /></a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Next.js_16-000000?style=flat&logo=next.js&logoColor=white" alt="Next.js 16" />
    <img src="https://img.shields.io/badge/Fastify_5-000000?style=flat&logo=fastify&logoColor=white" alt="Fastify 5" />
    <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Stellar-000000?style=flat&logo=stellar&logoColor=white" alt="Stellar" />
    <img src="https://img.shields.io/badge/Soroban-5200FF?style=flat&logo=rust&logoColor=white" alt="Soroban (Rust)" />
    <img src="https://img.shields.io/badge/PostgreSQL_16-316192?style=flat&logo=postgresql&logoColor=white" alt="PostgreSQL 16" />
    <img src="https://img.shields.io/badge/Valkey_%2F_Redis-DC382D?style=flat&logo=redis&logoColor=white" alt="Valkey / Redis" />
    <img src="https://img.shields.io/badge/Tailwind_CSS_4-06B6D4?style=flat&logo=tailwind-css&logoColor=white" alt="Tailwind CSS 4" />
    <img src="https://img.shields.io/badge/Groq_AI-111827?style=flat" alt="Groq AI" />
  </p>

  <p>
    <a href="https://autopilot-stellar-mauve.vercel.app/">Live Demo</a>
    &nbsp;&middot;&nbsp;
    <a href="https://youtu.be/OG6kS41sLGg">Demo Video</a>
    &nbsp;&middot;&nbsp;
    <a href="#quick-start">Quick Start</a>
    &nbsp;&middot;&nbsp;
    <a href="#documentation">Docs</a>
    &nbsp;&middot;&nbsp;
    <a href="https://github.com/thisisouvik/autopilot/issues">Report a Bug</a>
    &nbsp;&middot;&nbsp;
    <a href="https://github.com/thisisouvik/autopilot/discussions">Discussions</a>
  </p>
</div>

---

> [!IMPORTANT]
> **Testnet by Default:** AutoPilot currently defaults to **Stellar Testnet**, where transactions use test XLM and test USDC with zero real monetary value. Switching to Mainnet is controlled centrally by `STELLAR_NETWORK` in `backend/src/config/network.ts` and `NEXT_PUBLIC_STELLAR_NETWORK` in `frontend/src/lib/network.ts`. See [Quick Start](#quick-start) and [Contributing](#contributing) to run locally.

---

## Table of Contents

- [Overview](#overview)
- [Key Features](#key-features)
- [Architecture](#architecture)
- [Tech Stack](#tech-stack)
- [Blockchain and Smart Contracts](#blockchain-and-smart-contracts)
- [Screenshots](#screenshots)
- [Quick Start](#quick-start)
- [Project Structure](#project-structure)
- [Testing and Benchmarks](#testing-and-benchmarks)
- [Reliability and Error Handling](#reliability-and-error-handling)
- [Roadmap](#roadmap)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)
- [Contributors](#contributors)

---

## Overview

Consistent saving and investing are difficult when every transfer is manual. Traditional banking apps offer rigid recurring transfers, while on-chain wallets require users to sign every movement of funds by hand.

**AutoPilot** connects natural-language AI with Stellar's sub-second finality and fraction-of-a-cent fees. Describe a financial habit in plain English:

> *"Save 15% of every incoming XLM payment above 50 XLM into my Emergency Fund vault."*

AutoPilot parses the instruction into a schema-validated automation rule, monitors your wallet in real time via Stellar Horizon, and executes matching allocations autonomously into your isolated Soroban vault — bounded by atomic daily and weekly spending limits.

### Real-World Example

A freelancer receives client payouts in XLM or USDC at irregular intervals. Instead of manually splitting each deposit across savings, taxes, and investments, AutoPilot detects the incoming Horizon payment event, enforces the user's spending caps atomically in Redis/Valkey, executes the configured split on-chain, and updates linked savings goals automatically.

---

## Key Features

| Feature | Summary |
| :--- | :--- |
| **Natural-Language Rules** | Describe triggers and allocations in plain English; Groq AI (Qwen3) translates prompts into Zod-validated JSON rules. |
| **Isolated Soroban Vaults** | `VaultFactory` deploys per-user, non-custodial `AutopilotVault` instances on Stellar with owner-controlled withdrawals. |
| **Dual-Path Event Engine** | Horizon SSE streaming delivers low-latency direct execution paired with a deduplicated BullMQ fallback queue. |
| **XLM, USDC & Cron Triggers** | Supports event-driven XLM/USDC payment rules alongside recurring cron-based DCA and savings schedules. |
| **Atomic Spending Limits** | Redis/Valkey `limitGuard` enforces daily and weekly user limits atomically, failing closed if safety limits are exceeded. |
| **Goal Tracking & Insights** | Link automation rules to named savings targets (`Goal`) and track progress and AI-generated insights in real time. |
| **Varial Wallet Auth** | Challenge-signature authentication backed by Varial Wallet and `HttpOnly` JWT sessions. |
| **Production Self-Hosting** | Includes a full Docker Compose stack with PostgreSQL 16, PgBouncer, Valkey 8, Caddy, Prometheus, and Grafana. |

---

## Architecture

### System Overview

```mermaid
flowchart LR
    User(["User / Varial Wallet"]) -->|Wallet Auth & Sign| UI["Next.js 16 Frontend"]
    UI <-->|REST API / JWT| API["Fastify 5 Backend"]

    subgraph Platform ["AutoPilot Services"]
        API <--> AI["Groq AI Engine"]
        API <--> DB[("PostgreSQL 16")]
        API <--> Redis[("Valkey / Redis")]
        DB <--> Worker["Automation Worker"]
        Redis <--> Worker
    end

    Worker <-->|Horizon SSE & RPC| Stellar[("Stellar Network & Soroban")]
```

### Dual-Path Streaming & Execution

AutoPilot uses a dual-path processing pipeline so live payment events execute immediately without sacrificing at-least-once reliability across worker restarts.

```mermaid
flowchart TD
    User(["User / Varial Wallet"]) -->|Signs Auth & Withdrawals| Frontend["Next.js App"]
    Frontend -->|REST API| Backend["Fastify Backend"]
    Backend -->|Postgres| DB[("PostgreSQL / Neon")]

    subgraph Engine ["Automation Engine"]
        Horizon["Stellar Horizon"] -->|SSE Stream| StreamWorker["HorizonStream"]
        StreamWorker -->|1. Direct Path| Processor["Rule Processor"]
        StreamWorker -->|2. Fallback Path| Redis[("Valkey / BullMQ")]
        Redis -->|Retry Queue| Processor
        Scheduler["Cron Scheduler"] -->|Scheduled Jobs| Processor
    end

    Processor -->|engine_execute / Submit Tx| Soroban["Soroban AutopilotVault"]
    Soroban -->|On-Chain Allowances & Custody| Stellar["Stellar Network"]
```

### User Execution Flow

```mermaid
sequenceDiagram
    participant User
    participant AI as AI Coach
    participant Engine
    participant Stellar as Stellar Network

    User->>AI: "Save 10% of incoming payments"
    AI-->>Engine: Validated Rule (Trigger: payment, Asset: XLM, 10%)
    Engine->>Engine: Persist Rule to PostgreSQL

    Note over Engine,Stellar: Incoming wallet event detected via Horizon SSE
    Stellar-->>Engine: Event: User received 100 XLM
    Engine->>Engine: Claim txHash + Check Redis limitGuard
    Engine->>Stellar: Execute 10 XLM transfer to user vault
    Stellar-->>User: Vault & Goal balance +10 XLM
```

For a deeper architectural breakdown, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Tech Stack

| Layer | Technology | Role |
| :--- | :--- | :--- |
| **Frontend** | Next.js 16, React 19, Tailwind CSS 4, TypeScript | App Router dashboard, onboarding, AI chat, rule & vault management |
| **Wallet & Auth** | `@stellar/varial-sdk`, `jose`, `@fastify/jwt` | Challenge-signature login, `HttpOnly` JWT cookies, client-side signing |
| **Backend** | Fastify 5, Node.js 22, TypeScript, Zod v4, `tsup` | REST API, schema validation, rate limiting, circuit breakers |
| **Database** | PostgreSQL 16 (Neon / PgBouncer), Prisma Client | Users, rules, goals, vault metadata, deduplicated transaction logs |
| **Queues & Cache** | Valkey 8 / Redis (`ioredis`, `@upstash/redis`), BullMQ | Distributed leader lock, sliding-window rate limits, atomic spending caps, retries |
| **Blockchain** | `@stellar/stellar-sdk`, Horizon API, Soroban RPC | Account monitoring, payment execution, `VaultFactory` & `AutopilotVault` calls |
| **Smart Contracts** | Rust, `soroban-sdk` 29 | Non-custodial vault factory and per-user vault contract execution |
| **AI Engine** | Groq (`groq-sdk`, Qwen3 / Llama 3.3) | Natural-language rule parsing and financial coaching |
| **Observability** | Prometheus (`prom-client`), Grafana, Caddy, k6 | `/metrics` telemetry, dashboards, reverse proxy, load benchmarking |

---

## Blockchain and Smart Contracts

AutoPilot combines native Stellar payment rails with Soroban smart contracts for transparent, non-custodial automation:

- **VaultFactory (`contracts/contracts/src/factory.rs`):** Deploys an isolated `AutopilotVault` contract per user via `deploy_vault(owner, vault_type)` so ownership and balances remain separated per user on-chain.
- **AutopilotVault (`contracts/contracts/src/lib.rs`):** Initializes with the user as `owner` and the engine public key as authorized executor (`initialize(owner, engine)`), enforcing owner-only withdrawals and engine-scoped `engine_execute` transfers.
- **Encrypted Key Management:** Legacy/fallback vault keys are encrypted at rest with `AES-256-GCM` (`VAULT_ENCRYPTION_KEY`) and decrypted strictly in memory when signing is required.
- **Network Safety:** `backend/src/config/network.ts` derives Horizon URLs, Soroban RPC URLs, network passphrases, USDC issuers, and explorer links from `STELLAR_NETWORK` so a misconfigured variable fails closed onto Testnet.

### Testnet Deployment

| Component | Identifier | Explorer |
| :--- | :--- | :--- |
| **AutopilotVault Contract** | `CACYX7GWKABSUFUF5MV5UVRH62F6A2D2SUSAHVC4FTIIKARTIBVUW6BP` | [Stellar Lab](https://lab.stellar.org/r/testnet/contract/CACYX7GWKABSUFUF5MV5UVRH62F6A2D2SUSAHVC4FTIIKARTIBVUW6BP) |
| **VaultFactory Contract** | `CDDS2SVBJQY3XBGSXVMEOJGXVGNNJ3STBSAK34QFLEVXM4MQ2QVLF6N3` | [Stellar Lab](https://lab.stellar.org/r/testnet/contract/CDDS2SVBJQY3XBGSXVMEOJGXVGNNJ3STBSAK34QFLEVXM4MQ2QVLF6N3) |
| **Contract Deploy Tx** | `d3ad5ecb5401e3270c2fba9af35e04c2efd85f567bc6de87b362b2bbc4d06973` | [Stellar Expert](https://stellar.expert/explorer/testnet/tx/d3ad5ecb5401e3270c2fba9af35e04c2efd85f567bc6de87b362b2bbc4d06973) |
| **Engine Account** | `GBUQJORY2GBXU2Z3HUJJJEYO5SQCKCVM5YWTHIKNV7URUAPTOPFKKHLQ` | [Stellar Expert](https://stellar.expert/explorer/testnet/account/GBUQJORY2GBXU2Z3HUJJJEYO5SQCKCVM5YWTHIKNV7URUAPTOPFKKHLQ) |

---

## Screenshots

<details>
<summary><strong>Click to browse UI screenshots (desktop & mobile)</strong></summary>

<br />

| Onboarding | Main Dashboard |
| :---: | :---: |
| ![Onboarding](assets/screenshots/onboarding.png) | ![Home Dashboard](assets/screenshots/home.png) |
| *Connect with Varial Wallet to get started.* | *Track automated wealth, active rules, and recent on-chain activity.* |

| AI Financial Coach | Chat Rule Builder |
| :---: | :---: |
| ![AI Coach](assets/screenshots/autopilot.coach.png) | ![Chat Interface](assets/screenshots/autopilot.chat.png) |
| *Chat with the AI coach for rule ideas.* | *Conversational automation rule creation powered by Groq.* |

| Automation Rules | Goal Tracking |
| :---: | :---: |
| ![Automation Rules](assets/screenshots/rules.png) | ![Goal Tracking](assets/screenshots/goals.png) |
| *Inspect, pause, and manage active financial triggers.* | *Link rules to financial targets with automatic progress updates.* |

| On-Chain Vaults | Analytics |
| :---: | :---: |
| ![On-Chain Vaults](assets/screenshots/vault.png) | ![Analytics](assets/screenshots/analytics.png) |
| *Monitor vault balances and Soroban contract links.* | *Review execution volume and portfolio breakdowns.* |

| Account Settings | Mobile Onboarding & Dashboard |
| :---: | :---: |
| ![Account Settings](assets/screenshots/account.png) | ![Mobile Onboarding](assets/screenshots/mobile-onboarding.png) |
| *Configure daily/weekly limits and account preferences.* | *Responsive mobile onboarding and dashboard layout.* |

![Mobile Dashboard](assets/screenshots/mobile-home.png)

</details>

---

## Quick Start

### Prerequisites

| Tool | Requirement | Purpose |
| :--- | :--- | :--- |
| **Node.js** | `>= 22` | Backend API, worker, and Next.js frontend (matches CI) |
| **npm** | `>= 10` | Dependency and lockfile management |
| **Rust & Cargo** | `stable` | Building and testing Soroban smart contracts (`contracts/`) |
| **Varial Wallet** | Browser extension | Wallet authentication on Stellar Testnet |
| **Docker** *(optional)* | Compose v2 | Self-hosted Postgres, PgBouncer, Valkey, API, Worker, Caddy |

### 1. Clone the Repository

```bash
git clone https://github.com/thisisouvik/autopilot.git
cd autopilot
```

### 2. Backend Setup

```bash
cd backend
npm install
cp .env.example .env
```

Generate a Stellar engine keypair and a 64-character AES-256-GCM encryption key, then fund your Testnet engine account via Friendbot:

```bash
npm run gen-keypair
npm run friendbot
```

Start the API server (`http://localhost:3001`) and automation worker:

```bash
npm run dev       # Starts Fastify API server
npm run worker    # Optional: runs standalone BullMQ + Horizon stream worker
```

<details>
<summary><strong>Backend environment variables (<code>backend/.env.example</code>)</strong></summary>

```env
DATABASE_URL="postgresql://user:password@localhost:5432/autopilot"
JWT_SECRET="replace-with-at-least-32-random-characters"
VAULT_ENCRYPTION_KEY="<64-char-hex-from-npm-run-gen-keypair>"
GROQ_API_KEY="gsk_your_groq_api_key"
AUTOPILOT_PUBLIC_KEY="G..."
AUTOPILOT_SECRET_KEY="S..."
STELLAR_NETWORK="testnet"
REDIS_URL="redis://localhost:6379"
UPSTASH_REDIS_REST_URL=""
UPSTASH_REDIS_REST_TOKEN=""
ENGINE_SECRET="your-engine-secret"
PORT=3001
FRONTEND_URL="http://localhost:3000"
NODE_ENV="development"
```

</details>

### 3. Frontend Setup

```bash
cd frontend
npm install
cp .env.example .env
npx prisma generate
npm run dev       # Starts Next.js app on http://localhost:3000
```

<details>
<summary><strong>Frontend environment variables (<code>frontend/.env.example</code>)</strong></summary>

```env
NEXT_PUBLIC_API_URL="http://localhost:3001"
NEXT_PUBLIC_STELLAR_NETWORK="testnet"
```

</details>

### 4. Soroban Contracts *(optional)*

```bash
cd contracts
cargo test
stellar contract build
```

### 5. Self-Hosted Docker Stack *(alternative)*

Run PostgreSQL 16, PgBouncer, Valkey 8, `autopilot-api`, `autopilot-worker`, and Caddy with one command:

```bash
cp .env.docker.example .env.docker
docker compose --env-file .env.docker up -d --build
```

To include Prometheus and Uptime Kuma:

```bash
docker compose --env-file .env.docker --profile monitoring up -d
```

---

## Project Structure

```text
autopilot/
├── .github/
│   ├── ISSUE_TEMPLATE/         # Bug, feature, and contract issue templates
│   └── workflows/              # CI, Backend/Frontend CI, CodeQL, security & dependency audits
├── assets/                     # UI screenshots and verification captures
├── backend/
│   ├── src/
│   │   ├── api/                # Shared API helpers (cursor/offset pagination)
│   │   ├── config/             # Environment validation and Stellar network registry
│   │   ├── engine/             # Horizon SSE stream, processor, BullMQ queue, leader lock, limitGuard
│   │   ├── lib/                # DB pool, Redis/Valkey, circuit breaker, rate limit, metrics, logger
│   │   ├── middleware/         # JWT authentication middleware
│   │   ├── migrations/         # PostgreSQL schema and index migration scripts
│   │   ├── routes/             # Fastify REST endpoints (auth, chat, rules, goals, vault, health, metrics)
│   │   ├── schemas/            # Zod v4 request/response validation schemas
│   │   ├── scripts/            # genKeypair, friendbot, e2e, load-burst, seed-load-test
│   │   ├── stellar/            # Horizon queries, transaction submission, VaultFactory & vault helpers
│   │   └── tests/              # Vitest unit and integration test suites (25 files)
│   ├── Dockerfile
│   └── package.json
├── contracts/
│   ├── .cargo/audit.toml
│   ├── contracts/src/          # Soroban AutopilotVault (lib.rs), VaultFactory (factory.rs), tests (test.rs)
│   └── Cargo.toml
├── docs/                       # Architecture, API, Rules, Local Setup, and Testing guides
├── frontend/
│   ├── prisma/                 # Prisma schema for PostgreSQL models
│   └── src/
│       ├── app/                # Next.js App Router pages (onboarding, dashboard, chat, rules, goals, vault, account)
│       ├── components/         # Dashboard shell, sidebar, engine status panel
│       └── lib/                # Network config, auth/session helpers, insights, Prisma client
├── infra/                      # Caddyfile, Prometheus scrape config, Grafana dashboard JSON
├── tests/load/                 # Grafana k6 1,000-user suite and CI smoke check
├── docker-compose.yml
├── Makefile                    # Load test targets (load-seed, load-burst, load-test, load-smoke)
└── SECURITY.md
```

---

## Testing and Benchmarks

### Backend Unit & Integration Suite (Vitest)

```bash
cd backend
npx tsc --noEmit
npm run build
npm test
```

Covers schema validation, spending limit enforcement (`limitGuard`), leader lock election, Horizon deduplication, USDC/cron automation, circuit breakers, rate limiting, `VaultFactory` deployment, and Soroban `engine_execute`.

### Frontend Lint, Type-Check & Build

```bash
cd frontend
npx prisma generate
npm run lint -- --max-warnings=0
npx tsc --noEmit
npm run build
```

### Soroban Contract Suite

```bash
cd contracts
cargo fmt --check
cargo clippy -- -D warnings
cargo test
```

### End-to-End & 1,000-User Load Suite (`k6`)

```bash
# Backend Testnet E2E lifecycle check
cd backend && npx tsx src/scripts/e2e.ts

# Seed 1,000 benchmark wallets + run k6 load suite (see docs/TESTING.md)
make load-seed
make load-test
make load-smoke
```

---

## Reliability and Error Handling

| Failure Mode | Protection Mechanism |
| :--- | :--- |
| **Malformed AI Output** | Strict Zod v4 schemas reject invalid AI rule JSON and ask the user to rephrase. |
| **Duplicate Payment Events** | Database-level unique constraint (`txHash`) claims each payment once before execution. |
| **Horizon Stream Drops** | Dual-path BullMQ queue + stream reconnection + Redis leader lock preserve delivery across restarts. |
| **Spending Limit Bypass / Races** | Redis/Valkey `limitGuard` performs atomic limit checks and fails closed when caps are reached. |
| **Upstream RPC / API Stalls** | Configurable timeouts and circuit breakers protect Horizon, Soroban RPC, and Groq calls. |
| **Keypair & Secret Exposure** | Challenge-signature login, `HttpOnly` JWT cookies, AES-256-GCM vault key encryption, and startup env validation. |

---

## Roadmap

| Status | Milestone |
| :---: | :--- |
| **Done** | Natural-language rule creation via Groq AI & Zod v4 validation |
| **Done** | Automated XLM and USDC savings/investment rules + cron schedules |
| **Done** | Soroban `AutopilotVault` and `VaultFactory` per-user non-custodial vault deployment |
| **Done** | Dual-path Horizon SSE + BullMQ engine with leader lock, `limitGuard`, and deduplication |
| **Done** | Self-hosted Docker Compose stack (PgBouncer, Valkey, Prometheus, Grafana, Caddy) & `k6` 1,000-user suite |
| **Planned** | Multi-sig vault approvals and hardware-wallet friendly signing policies |
| **Planned** | Multi-chain expansion and native mobile client |
| **Planned** | External smart-contract security audit prior to Mainnet launch |

---

## Documentation

| Guide | Description |
| :--- | :--- |
| [Local Development Setup](docs/LOCAL_SETUP.md) | Step-by-step setup for Neon, Upstash/Valkey, Groq, and Stellar Testnet |
| [Architecture Deep-Dive](docs/ARCHITECTURE.md) | Dual-path streaming, BullMQ deduplication, and Soroban custody model |
| [REST API Reference](docs/API.md) | Endpoint contracts, auth flow, and response payloads |
| [Supported Rule Patterns](docs/RULES.md) | Natural-language prompt patterns and JSON rule schema examples |
| [Testing & Load Benchmarking](docs/TESTING.md) | Vitest, Cargo tests, `k6` 1,000-wallet seeding, and SLA targets |

---

## Contributing

Contributions — bug fixes, features, documentation improvements, and Soroban contract hardening — are welcome.

1. Read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md).
2. Browse [open issues](https://github.com/thisisouvik/autopilot/issues) (including [`good first issue`](https://github.com/thisisouvik/autopilot/issues?q=is%3Aissue+label%3A%22good+first+issue%22)).
3. Fork the repository, create a feature branch, run tests locally, and open a Pull Request.

---

## Security

AutoPilot handles Stellar transactions, authentication challenges, and encrypted vault credentials. **Please do not disclose security vulnerabilities in public issues.**

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/thisisouvik/autopilot/security/advisories/new) and review [SECURITY.md](SECURITY.md) for our disclosure policy.

---

## License

This project is licensed under the **MIT License** — see [LICENSE](LICENSE) for full terms.

---

## Contributors

Thanks to everyone who has contributed to AutoPilot:

<a href="https://github.com/thisisouvik/autopilot/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=thisisouvik/autopilot" alt="AutoPilot Contributors" />
</a>

<sub>Contributor graph generated by <a href="https://contrib.rocks">contrib.rocks</a></sub>

---

<div align="center">
  <p>If AutoPilot helps you build or automate on Stellar, consider giving the repository a star.</p>
  <a href="https://github.com/thisisouvik/autopilot/stargazers">
    <img src="https://img.shields.io/github/stars/thisisouvik/autopilot?style=social" alt="Star AutoPilot on GitHub" />
  </a>
</div>
