import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const redisStore = new Map<string, { value: string; ttl?: number }>();
let dbHealthy = true;
let redisAvailable = true;
let redisPingOk = true;
let horizonOk = true;
let sorobanOk = true;
let engineBalance = "25.0000000";

const mockSql = vi.fn(async () => {
  if (!dbHealthy) {
    throw new Error("Connection refused");
  }
  return [{ healthy: 1 }];
});

const mockRedis = {
  ping: vi.fn(async () => {
    if (!redisPingOk) {
      throw new Error("Redis connection failed");
    }
    return "PONG";
  }),
  get: vi.fn(async (key: string) => {
    return redisStore.get(key)?.value ?? null;
  }),
  set: vi.fn(async (key: string, value: string, opts?: { ex?: number }) => {
    redisStore.set(key, { value, ttl: opts?.ex });
    return "OK";
  }),
  del: vi.fn(async (key: string) => {
    return redisStore.delete(key) ? 1 : 0;
  }),
};

const mockHorizon = {
  accounts: () => ({
    accountId: () => ({
      call: vi.fn(async () => ({
        balances: [{ asset_type: "native", balance: engineBalance }],
      })),
    }),
  }),
};

vi.mock("../lib/db", () => ({
  getDb: () => mockSql,
}));

vi.mock("../lib/redis", () => ({
  getRedis: () => (redisAvailable ? mockRedis : null),
}));

vi.mock("../stellar/horizon", () => ({
  HORIZON_URL: "https://horizon-testnet.stellar.org",
  getHorizon: () => mockHorizon,
}));

vi.mock("../config/network", () => ({
  SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
}));

import healthRoutes from "../routes/health";
import {
  WORKER_HEARTBEAT_KEY,
  WORKER_HEARTBEAT_TTL_SECONDS,
  startWorkerHeartbeat,
} from "../engine/heartbeat";

describe("Health Probes (/health, /health/live, /health/ready) & Worker Heartbeat", () => {
  let server: FastifyInstance;
  const originalPublicKey = process.env.AUTOPILOT_PUBLIC_KEY;

  beforeAll(async () => {
    server = Fastify();
    await server.register(healthRoutes);
    await server.ready();
  });

  afterAll(async () => {
    await server.close();
    if (originalPublicKey === undefined) {
      delete process.env.AUTOPILOT_PUBLIC_KEY;
    } else {
      process.env.AUTOPILOT_PUBLIC_KEY = originalPublicKey;
    }
  });

  beforeEach(() => {
    redisStore.clear();
    dbHealthy = true;
    redisAvailable = true;
    redisPingOk = true;
    horizonOk = true;
    sorobanOk = true;
    engineBalance = "25.0000000";
    process.env.AUTOPILOT_PUBLIC_KEY =
      "GA2C5RFPE6GCKMY3US5PAB6UZLKIGSPIUKSLRB6ZN7BM3ICFSS6HXIPP";
    vi.clearAllMocks();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("soroban")) {
          if (!sorobanOk) {
            return new Response("Service Unavailable", { status: 503 });
          }
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: "healthy" } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (!horizonOk) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response(JSON.stringify({ horizon_version: "2.0.0" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("GET /health/live returns 200 OK without querying external dependencies", async () => {
    const response = await server.inject({
      method: "GET",
      url: "/health/live",
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(response.payload) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(typeof body.uptime).toBe("number");
    expect(typeof body.timestamp).toBe("string");
    expect(mockSql).not.toHaveBeenCalled();
    expect(mockRedis.ping).not.toHaveBeenCalled();
  });

  it("GET /health retains backward-compatible behavior", async () => {
    const okResponse = await server.inject({ method: "GET", url: "/health" });
    expect(okResponse.statusCode).toBe(200);
    const okBody = JSON.parse(okResponse.payload) as Record<string, unknown>;
    expect(okBody.status).toBe("ok");
    expect(okBody.db).toBe("ok");
    expect(okBody.horizon).toBe("ok");
    expect(okBody.redis).toBe("ok");
    expect(okBody.engine).toBe("ok");

    dbHealthy = false;
    const downResponse = await server.inject({ method: "GET", url: "/health" });
    expect(downResponse.statusCode).toBe(503);
    const downBody = JSON.parse(downResponse.payload) as Record<string, unknown>;
    expect(downBody.status).toBe("degraded");
  });

  it("GET /health/ready returns 200 ok when all dependencies and worker heartbeat are healthy", async () => {
    redisStore.set(WORKER_HEARTBEAT_KEY, {
      value: JSON.stringify({
        timestamp: new Date().toISOString(),
        leader: true,
        activeQueues: ["autopilot-payment-events", "autopilot-cron-rules"],
        monitoredWallets: 12,
      }),
      ttl: WORKER_HEARTBEAT_TTL_SECONDS,
    });

    const response = await server.inject({
      method: "GET",
      url: "/health/ready",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload) as {
      status: string;
      db: string;
      redis: string;
      horizon: string;
      soroban: string;
      engine: string;
      worker: string;
      warnings: string[];
      checks: {
        worker: {
          stale: boolean;
          heartbeat: { leader: boolean; monitoredWallets: number };
        };
      };
    };

    expect(body.status).toBe("ok");
    expect(body.db).toBe("ok");
    expect(body.redis).toBe("ok");
    expect(body.horizon).toBe("ok");
    expect(body.soroban).toBe("ok");
    expect(body.engine).toBe("ok");
    expect(body.worker).toBe("ok");
    expect(body.warnings).toEqual([]);
    expect(body.checks.worker.stale).toBe(false);
    expect(body.checks.worker.heartbeat.leader).toBe(true);
    expect(body.checks.worker.heartbeat.monitoredWallets).toBe(12);
  });

  it("GET /health/ready returns 503 when Postgres is down", async () => {
    dbHealthy = false;
    redisStore.set(WORKER_HEARTBEAT_KEY, {
      value: JSON.stringify({
        timestamp: new Date().toISOString(),
        leader: true,
        activeQueues: [],
        monitoredWallets: 0,
      }),
    });

    const response = await server.inject({
      method: "GET",
      url: "/health/ready",
    });

    expect(response.statusCode).toBe(503);
    const body = JSON.parse(response.payload) as { status: string; db: string };
    expect(body.status).toBe("down");
    expect(body.db).toBe("down");
  });

  it("GET /health/ready returns 503 when Valkey/Redis is down or unconfigured", async () => {
    redisPingOk = false;
    const failedPingResponse = await server.inject({
      method: "GET",
      url: "/health/ready",
    });
    expect(failedPingResponse.statusCode).toBe(503);
    const failedBody = JSON.parse(failedPingResponse.payload) as {
      status: string;
      redis: string;
    };
    expect(failedBody.status).toBe("down");
    expect(failedBody.redis).toBe("down");

    redisAvailable = false;
    const missingRedisResponse = await server.inject({
      method: "GET",
      url: "/health/ready",
    });
    expect(missingRedisResponse.statusCode).toBe(503);
  });

  it("GET /health/ready returns degraded warning when worker heartbeat is missing or stale (>45s)", async () => {
    // Missing heartbeat (worker stopped)
    const missingRes = await server.inject({
      method: "GET",
      url: "/health/ready",
    });
    expect(missingRes.statusCode).toBe(200);
    const missingBody = JSON.parse(missingRes.payload) as {
      status: string;
      worker: string;
      warnings: string[];
      checks: { worker: { stale: boolean } };
    };
    expect(missingBody.status).toBe("degraded");
    expect(missingBody.worker).toBe("degraded");
    expect(missingBody.checks.worker.stale).toBe(true);
    expect(missingBody.warnings.some((w) => w.includes("worker"))).toBe(true);

    // Stale heartbeat (50s old > 45s)
    redisStore.set(WORKER_HEARTBEAT_KEY, {
      value: JSON.stringify({
        timestamp: new Date(Date.now() - 50_000).toISOString(),
        leader: true,
        activeQueues: ["autopilot-payment-events"],
        monitoredWallets: 3,
      }),
    });

    const staleRes = await server.inject({
      method: "GET",
      url: "/health/ready",
    });
    expect(staleRes.statusCode).toBe(200);
    const staleBody = JSON.parse(staleRes.payload) as {
      status: string;
      worker: string;
      warnings: string[];
      checks: { worker: { stale: boolean; ageMs: number } };
    };
    expect(staleBody.status).toBe("degraded");
    expect(staleBody.worker).toBe("degraded");
    expect(staleBody.checks.worker.stale).toBe(true);
    expect(staleBody.checks.worker.ageMs).toBeGreaterThan(45_000);
    expect(staleBody.warnings.some((w) => w.includes("stale"))).toBe(true);
  });

  it("GET /health/ready surfaces degraded warning when Soroban RPC is unreachable", async () => {
    sorobanOk = false;
    redisStore.set(WORKER_HEARTBEAT_KEY, {
      value: JSON.stringify({
        timestamp: new Date().toISOString(),
        leader: true,
        activeQueues: [],
        monitoredWallets: 0,
      }),
    });

    const response = await server.inject({
      method: "GET",
      url: "/health/ready",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload) as {
      status: string;
      soroban: string;
      warnings: string[];
    };
    expect(body.status).toBe("degraded");
    expect(body.soroban).toBe("down");
    expect(body.warnings.some((w) => w.includes("soroban"))).toBe(true);
  });

  it("worker heartbeat writes every 15s with 45s TTL and clears immediately on stop", async () => {
    vi.useFakeTimers();

    let walletCount = 4;
    const stopHeartbeat = startWorkerHeartbeat({
      leader: () => true,
      activeQueues: () => ["autopilot-payment-events", "autopilot-cron-rules"],
      monitoredWallets: () => walletCount,
    });

    // Flush immediate initial heartbeat promise
    await vi.advanceTimersByTimeAsync(0);

    expect(mockRedis.set).toHaveBeenCalledTimes(1);
    const initialEntry = redisStore.get(WORKER_HEARTBEAT_KEY);
    expect(initialEntry?.ttl).toBe(45);
    expect(JSON.parse(initialEntry!.value)).toMatchObject({
      leader: true,
      activeQueues: ["autopilot-payment-events", "autopilot-cron-rules"],
      monitoredWallets: 4,
    });

    // Advance 15 seconds for next periodic heartbeat
    walletCount = 7;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mockRedis.set).toHaveBeenCalledTimes(2);
    expect(JSON.parse(redisStore.get(WORKER_HEARTBEAT_KEY)!.value)).toMatchObject({
      monitoredWallets: 7,
    });

    // Stopping worker heartbeat removes the key immediately so /health/ready surfaces it
    await stopHeartbeat();
    expect(mockRedis.del).toHaveBeenCalledWith(WORKER_HEARTBEAT_KEY);
    expect(redisStore.has(WORKER_HEARTBEAT_KEY)).toBe(false);

    vi.useRealTimers();
    const readyAfterStop = await server.inject({
      method: "GET",
      url: "/health/ready",
    });
    const body = JSON.parse(readyAfterStop.payload) as {
      status: string;
      worker: string;
    };
    expect(body.status).toBe("degraded");
    expect(body.worker).toBe("degraded");
  });
});
