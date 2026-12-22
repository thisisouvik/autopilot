import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { HORIZON_URL, getHorizon } from "../stellar/horizon";
import { SOROBAN_RPC_URL } from "../config/network";
import { getDb } from "../lib/db";
import { getRedis } from "../lib/redis";
import {
  WORKER_HEARTBEAT_KEY,
  WORKER_HEARTBEAT_STALE_MS,
  type WorkerHeartbeat,
} from "../engine/heartbeat";

type DependencyStatus = "ok" | "degraded" | "down";

interface DependencyCheck {
  status: DependencyStatus;
  detail?: string;
}

interface EngineCheck extends DependencyCheck {
  exists: boolean;
  balanceXlm: number | null;
  minimumBalanceXlm: number;
}

interface WorkerCheck extends DependencyCheck {
  stale: boolean;
  ageMs: number | null;
  heartbeat: WorkerHeartbeat | null;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MIN_ENGINE_BALANCE_XLM = 3;

function configuredNumber(name: string, fallback: number, minimum: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, dependency: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${dependency} health check timed out`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function checkDatabase(timeoutMs: number): Promise<DependencyCheck> {
  try {
    const sql = getDb();
    await withTimeout(sql`SELECT 1 AS healthy`, timeoutMs, "database");
    return { status: "ok" };
  } catch {
    return { status: "down", detail: "Database query failed" };
  }
}

async function checkHorizon(timeoutMs: number): Promise<DependencyCheck> {
  try {
    const response = await withTimeout(fetch(HORIZON_URL), timeoutMs, "Horizon");
    if (!response.ok) {
      return { status: "down", detail: `Horizon returned HTTP ${response.status}` };
    }
    return { status: "ok" };
  } catch {
    return { status: "down", detail: "Horizon is unreachable" };
  }
}

async function checkSorobanRpc(timeoutMs: number): Promise<DependencyCheck> {
  try {
    const response = await withTimeout(
      fetch(SOROBAN_RPC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
      }),
      timeoutMs,
      "Soroban RPC",
    );
    if (!response.ok) {
      return { status: "down", detail: `Soroban RPC returned HTTP ${response.status}` };
    }

    const body = (await response.json().catch(() => null)) as {
      error?: { message?: string };
      result?: { status?: string };
    } | null;

    if (body?.error) {
      return {
        status: "degraded",
        detail: body.error.message ?? "Soroban RPC returned an error",
      };
    }
    if (body?.result?.status && body.result.status !== "healthy") {
      return {
        status: "degraded",
        detail: `Soroban RPC status is ${body.result.status}`,
      };
    }

    return { status: "ok" };
  } catch {
    return { status: "down", detail: "Soroban RPC is unreachable" };
  }
}

async function checkRedis(timeoutMs: number, required: boolean): Promise<DependencyCheck> {
  const failureStatus: DependencyStatus = required ? "down" : "degraded";
  const redis = getRedis();
  if (!redis) {
    return { status: failureStatus, detail: "Redis/Valkey is not configured" };
  }

  try {
    const response = await withTimeout(redis.ping(), timeoutMs, "Redis");
    if (String(response).toUpperCase() !== "PONG") {
      return { status: failureStatus, detail: "Redis/Valkey returned an unexpected response" };
    }
    return { status: "ok" };
  } catch {
    return { status: failureStatus, detail: "Redis/Valkey ping failed" };
  }
}

async function checkEngineAccount(
  timeoutMs: number,
  minimumBalanceXlm: number,
): Promise<EngineCheck> {
  const publicKey = process.env.AUTOPILOT_PUBLIC_KEY;
  if (!publicKey) {
    return {
      status: "degraded",
      detail: "AUTOPILOT_PUBLIC_KEY is not configured",
      exists: false,
      balanceXlm: null,
      minimumBalanceXlm,
    };
  }

  try {
    const account = await withTimeout(
      getHorizon().accounts().accountId(publicKey).call(),
      timeoutMs,
      "engine account",
    );
    const nativeBalance = account.balances.find(
      (balance: { asset_type: string; balance?: string }) => balance.asset_type === "native",
    );
    const balanceXlm = Number(nativeBalance?.balance ?? 0);
    const hasMinimumBalance = balanceXlm >= minimumBalanceXlm;

    return {
      status: hasMinimumBalance ? "ok" : "degraded",
      detail: hasMinimumBalance
        ? undefined
        : `Engine balance is below ${minimumBalanceXlm.toFixed(2)} XLM`,
      exists: true,
      balanceXlm,
      minimumBalanceXlm,
    };
  } catch (error: unknown) {
    const notFound =
      typeof error === "object" &&
      error !== null &&
      (error as { response?: { status?: number } }).response?.status === 404;
    return {
      status: "degraded",
      detail: notFound ? "Engine account does not exist on the active network" : "Engine account check failed",
      exists: false,
      balanceXlm: null,
      minimumBalanceXlm,
    };
  }
}

function parseHeartbeatPayload(raw: unknown): WorkerHeartbeat | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }

  if (typeof candidate !== "object" || candidate === null) {
    return null;
  }

  const record = candidate as Record<string, unknown>;
  const rawTimestamp = record.timestamp;
  if (typeof rawTimestamp !== "string" && typeof rawTimestamp !== "number") {
    return null;
  }

  const timestampMs =
    typeof rawTimestamp === "number" ? rawTimestamp : Date.parse(rawTimestamp);
  if (!Number.isFinite(timestampMs)) {
    return null;
  }

  return {
    timestamp: new Date(timestampMs).toISOString(),
    leader: Boolean(record.leader),
    activeQueues: Array.isArray(record.activeQueues)
      ? record.activeQueues.map((q) => String(q))
      : [],
    monitoredWallets:
      typeof record.monitoredWallets === "number" && Number.isFinite(record.monitoredWallets)
        ? record.monitoredWallets
        : 0,
  };
}

async function checkWorkerHeartbeat(
  timeoutMs: number,
  staleAfterMs: number,
): Promise<WorkerCheck> {
  const redis = getRedis();
  if (!redis) {
    return {
      status: "degraded",
      detail: "Cannot verify worker heartbeat (Redis/Valkey is not configured)",
      stale: true,
      ageMs: null,
      heartbeat: null,
    };
  }

  try {
    const raw = await withTimeout(
      redis.get<string | WorkerHeartbeat>(WORKER_HEARTBEAT_KEY),
      timeoutMs,
      "worker heartbeat",
    );

    if (raw === null || raw === undefined) {
      return {
        status: "degraded",
        detail: "Worker heartbeat missing (autopilot-worker may be stopped)",
        stale: true,
        ageMs: null,
        heartbeat: null,
      };
    }

    const heartbeat = parseHeartbeatPayload(raw);
    if (!heartbeat) {
      return {
        status: "degraded",
        detail: "Worker heartbeat payload is malformed",
        stale: true,
        ageMs: null,
        heartbeat: null,
      };
    }

    const ageMs = Math.max(0, Date.now() - Date.parse(heartbeat.timestamp));
    if (ageMs > staleAfterMs) {
      return {
        status: "degraded",
        detail: `Worker heartbeat is stale (${Math.round(ageMs / 1000)}s > ${Math.round(staleAfterMs / 1000)}s)`,
        stale: true,
        ageMs,
        heartbeat,
      };
    }

    return {
      status: "ok",
      stale: false,
      ageMs,
      heartbeat,
    };
  } catch {
    return {
      status: "degraded",
      detail: "Failed to read worker heartbeat from Redis/Valkey",
      stale: true,
      ageMs: null,
      heartbeat: null,
    };
  }
}

export default async function healthRoutes(server: FastifyInstance) {
  // Lightweight liveness probe — verifies Fastify event loop is responsive.
  server.get("/health/live", async (_request: FastifyRequest, reply: FastifyReply) => {
    await new Promise<void>((resolve) => setImmediate(resolve));

    reply.header("Cache-Control", "no-store");
    return reply.status(200).send({
      status: "ok",
      uptime: Math.floor(process.uptime()),
      environment: process.env.NODE_ENV || "development",
      timestamp: new Date().toISOString(),
    });
  });

  // Full system readiness probe — verifies Postgres, Valkey/Redis, Stellar RPCs,
  // Engine XLM balance, and autopilot-worker heartbeat freshness.
  server.get("/health/ready", async (_request: FastifyRequest, reply: FastifyReply) => {
    const timeoutMs = configuredNumber("HEALTH_CHECK_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 1);
    const minimumBalanceXlm = configuredNumber(
      "MIN_ENGINE_BALANCE_XLM",
      DEFAULT_MIN_ENGINE_BALANCE_XLM,
      0,
    );
    const staleAfterMs = configuredNumber(
      "WORKER_HEARTBEAT_STALE_MS",
      WORKER_HEARTBEAT_STALE_MS,
      1000,
    );

    const [db, redis, horizon, soroban, engine, worker] = await Promise.all([
      checkDatabase(timeoutMs),
      checkRedis(timeoutMs, true),
      checkHorizon(timeoutMs),
      checkSorobanRpc(timeoutMs),
      checkEngineAccount(timeoutMs, minimumBalanceXlm),
      checkWorkerHeartbeat(timeoutMs, staleAfterMs),
    ]);

    const checks = { db, redis, horizon, soroban, engine, worker };
    const warnings: string[] = [];
    for (const [name, check] of Object.entries(checks)) {
      if (check.status !== "ok") {
        warnings.push(check.detail ? `${name}: ${check.detail}` : `${name}: ${check.status}`);
      }
    }

    const criticalDependencyDown = db.status === "down" || redis.status === "down";
    const statusCode = criticalDependencyDown ? 503 : 200;
    const overallStatus: DependencyStatus = criticalDependencyDown
      ? "down"
      : warnings.length > 0
        ? "degraded"
        : "ok";

    reply.header("Cache-Control", "no-store");
    return reply.status(statusCode).send({
      status: overallStatus,
      uptime: Math.floor(process.uptime()),
      environment: process.env.NODE_ENV || "development",
      db: db.status,
      redis: redis.status,
      horizon: horizon.status,
      soroban: soroban.status,
      engine: engine.status,
      worker: worker.status,
      engine_balance: engine.balanceXlm === null ? "N/A" : `${engine.balanceXlm.toFixed(2)} XLM`,
      warnings,
      checks,
      memory: {
        rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
        heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      },
      timestamp: new Date().toISOString(),
    });
  });

  // Legacy health endpoint retained for backward compatibility.
  server.get("/health", async (_request: FastifyRequest, reply: FastifyReply) => {
    const timeoutMs = configuredNumber("HEALTH_CHECK_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 1);
    const minimumBalanceXlm = configuredNumber(
      "MIN_ENGINE_BALANCE_XLM",
      DEFAULT_MIN_ENGINE_BALANCE_XLM,
      0,
    );

    const [db, horizon, redis, engine] = await Promise.all([
      checkDatabase(timeoutMs),
      checkHorizon(timeoutMs),
      checkRedis(timeoutMs, false),
      checkEngineAccount(timeoutMs, minimumBalanceXlm),
    ]);

    const criticalDependencyDown = db.status === "down" || horizon.status === "down";
    const statusCode = criticalDependencyDown ? 503 : 200;

    reply.header("Cache-Control", "no-store");
    return reply.status(statusCode).send({
      status: criticalDependencyDown ? "degraded" : "ok",
      uptime: Math.floor(process.uptime()),
      environment: process.env.NODE_ENV || "development",
      db: db.status,
      horizon: horizon.status,
      redis: redis.status,
      engine: engine.status,
      engine_balance: engine.balanceXlm === null ? "N/A" : `${engine.balanceXlm.toFixed(2)} XLM`,
      checks: { db, horizon, redis, engine },
      memory: {
        rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
        heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      },
      timestamp: new Date().toISOString(),
    });
  });
}
