import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { Keypair } from "@stellar/stellar-sdk";

const store = new Map<string, string | number>();
const { mockSql, mockGroqCreate, mockHorizonAccountCall } = vi.hoisted(() => ({
  mockSql: vi.fn(),
  mockGroqCreate: vi.fn(),
  mockHorizonAccountCall: vi.fn(),
}));

const mockRedis = {
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  set: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
    return "OK";
  }),
  incr: vi.fn(async (key: string) => {
    const next = Number(store.get(key) ?? 0) + 1;
    store.set(key, next);
    return next;
  }),
  expire: vi.fn(async () => 1),
};

vi.mock("../lib/db", () => ({
  getDb: () => mockSql,
}));

vi.mock("../lib/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/redis")>();
  return {
    ...actual,
    getRedis: () => mockRedis,
  };
});

vi.mock("groq-sdk", () => ({
  default: class MockGroq {
    chat = {
      completions: {
        create: mockGroqCreate,
      },
    };
  },
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: class MockHorizonServer {
        accounts() {
          return {
            accountId: () => ({
              call: mockHorizonAccountCall,
            }),
          };
        }
      },
    },
  };
});

import { checkRateLimit, setRedisClientForTest } from "../lib/redis";
import { CircuitBreaker, CircuitOpenError } from "../lib/circuitBreaker";
import { populateUserFromSession, resolveRateLimitKey, resolveTierMax } from "../lib/rateLimit";
import authRoutes from "../routes/auth";
import chatRoutes, { groqCircuitBreaker } from "../routes/chat";
import { fetchAccountBalances, horizonCircuitBreaker } from "../stellar/horizon";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const PUBLIC_KEY = Keypair.random().publicKey();

describe("Sliding-Window Rate Limiting, Circuit Breaker & Caching (Issue #228)", () => {
  let server: FastifyInstance;
  let sessionCookie: string;
  const originalGroqKey = process.env.GROQ_API_KEY;
  const originalJwtSecret = process.env.JWT_SECRET;

  beforeAll(async () => {
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.JWT_SECRET = "test-jwt-secret";

    server = Fastify();
    await server.register(import("@fastify/jwt"), {
      secret: "test-jwt-secret",
      cookie: { cookieName: "session", signed: false },
    });
    await server.register(import("@fastify/cookie"));
    server.register(authRoutes, { prefix: "/api/auth" });
    server.register(chatRoutes, { prefix: "/api/chat" });
    await server.ready();

    sessionCookie = server.jwt.sign({ id: USER_ID, publicKey: PUBLIC_KEY });
  });

  afterAll(async () => {
    await server.close();
    if (originalGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = originalGroqKey;
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
  });

  beforeEach(() => {
    store.clear();
    mockSql.mockReset();
    mockGroqCreate.mockReset();
    mockHorizonAccountCall.mockReset();
    groqCircuitBreaker.reset();
    horizonCircuitBreaker.reset();
    vi.clearAllMocks();
    setRedisClientForTest(mockRedis as any);
  });

  afterEach(() => {
    setRedisClientForTest(null);
    vi.useRealTimers();
  });

  it("enforces sliding-window quotas across adjacent buckets", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T12:00:00.000Z"));

    // Send 8 requests in window 0 (max 10)
    for (let i = 0; i < 8; i++) {
      const res = await checkRateLimit("wallet:test", 10, 60);
      expect(res.allowed).toBe(true);
    }

    // Move into window 1 (60s) + 30s into window 1 (prevWeight = 0.5 -> weighted prev = 4)
    vi.advanceTimersByTime(90_000);

    // 6 requests allowed (4 + 6 = 10), 7th exceeds sliding quota (4 + 7 = 11 > 10)
    for (let i = 0; i < 6; i++) {
      const res = await checkRateLimit("wallet:test", 10, 60);
      expect(res.allowed).toBe(true);
    }

    const blocked = await checkRateLimit("wallet:test", 10, 60);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("resolves tiered rate-limit keys and limits by route", () => {
    const authReq = {
      url: "/api/auth/challenge",
      ip: "1.2.3.4",
      body: { publicKey: PUBLIC_KEY },
    } as never;
    expect(resolveRateLimitKey(authReq)).toBe(`wallet:${PUBLIC_KEY}`);
    expect(resolveTierMax(authReq)).toBe(10);

    const chatReq = {
      url: "/api/chat",
      ip: "1.2.3.4",
      user: { publicKey: PUBLIC_KEY },
    } as never;
    expect(resolveRateLimitKey(chatReq)).toBe(`wallet:${PUBLIC_KEY}`);
    expect(resolveTierMax(chatReq)).toBe(15);

    const genericReq = { url: "/api/goals", ip: "1.2.3.4" } as never;
    expect(resolveRateLimitKey(genericReq)).toBe("ip:1.2.3.4");
    expect(resolveTierMax(genericReq)).toBe(100);
  });

  it("returns 429 Too Many Requests on /api/auth/challenge and /api/chat bursts", async () => {
    mockSql.mockResolvedValue([]);

    // Burst 10 auth challenges -> allowed, 11th -> 429
    for (let i = 0; i < 10; i++) {
      const res = await server.inject({
        method: "POST",
        url: "/api/auth/challenge",
        payload: { publicKey: PUBLIC_KEY },
      });
      expect(res.statusCode).toBe(200);
    }

    const authBlocked = await server.inject({
      method: "POST",
      url: "/api/auth/challenge",
      payload: { publicKey: PUBLIC_KEY },
    });
    expect(authBlocked.statusCode).toBe(429);
    expect(authBlocked.headers["retry-after"]).toBeDefined();

    // Burst 15 chat requests -> allowed, 16th -> 429
    mockGroqCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ kind: "advice", message: "Save steadily." }) } }],
    });

    for (let i = 0; i < 15; i++) {
      const res = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "How am I doing?" },
      });
      expect(res.statusCode).toBe(200);
    }

    const chatBlocked = await server.inject({
      method: "POST",
      url: "/api/chat",
      cookies: { session: sessionCookie },
      payload: { message: "How am I doing?" },
    });
    expect(chatBlocked.statusCode).toBe(429);
    expect(chatBlocked.headers["retry-after"]).toBeDefined();
  });

  it("CircuitBreaker opens on transient 429/5xx errors, fast-fails, and recovers via HALF_OPEN", async () => {
    vi.useFakeTimers();
    const breaker = new CircuitBreaker({
      name: "test-service",
      failureThreshold: 2,
      resetTimeoutMs: 10_000,
      maxRetries: 1,
      baseDelayMs: 0,
    });

    const transientErr = Object.assign(new Error("429 Too Many Requests"), { status: 429 });
    const notFoundErr = Object.assign(new Error("Not Found"), { response: { status: 404 } });

    // Non-transient 404 must not trip breaker or retry
    const op404 = vi.fn().mockRejectedValue(notFoundErr);
    await expect(breaker.execute(op404)).rejects.toThrow("Not Found");
    expect(op404).toHaveBeenCalledTimes(1);
    expect(breaker.getState()).toBe("CLOSED");

    // Two failed executions (each with 1 retry) trip the breaker to OPEN
    const opFail = vi.fn().mockRejectedValue(transientErr);
    await expect(breaker.execute(opFail)).rejects.toThrow("429");
    expect(breaker.getState()).toBe("CLOSED");
    await expect(breaker.execute(opFail)).rejects.toThrow("429");
    expect(breaker.getState()).toBe("OPEN");

    // Calls while OPEN fail fast with CircuitOpenError without invoking upstream
    const opSkipped = vi.fn().mockResolvedValue("ok");
    await expect(breaker.execute(opSkipped)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(opSkipped).not.toHaveBeenCalled();

    // Advance past resetTimeoutMs -> HALF_OPEN -> succeeds -> CLOSED
    vi.advanceTimersByTime(10_500);
    expect(breaker.getState()).toBe("HALF_OPEN");
    await expect(breaker.execute(async () => "recovered")).resolves.toBe("recovered");
    expect(breaker.getState()).toBe("CLOSED");
  });

  it("opens Groq circuit breaker on transient errors and returns 503 with Retry-After", async () => {
    mockSql.mockResolvedValue([]);
    mockGroqCreate.mockRejectedValue(Object.assign(new Error("Rate limit exceeded"), { status: 429 }));

    for (let i = 0; i < 3; i++) {
      const res = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "Save 10 XLM" },
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers["retry-after"]).toBeDefined();
    }

    expect(groqCircuitBreaker.getState()).toBe("OPEN");
    const callsBeforeFastFail = mockGroqCreate.mock.calls.length;

    const fastFailRes = await server.inject({
      method: "POST",
      url: "/api/chat",
      cookies: { session: sessionCookie },
      payload: { message: "Save 10 XLM" },
    });
    expect(fastFailRes.statusCode).toBe(503);
    expect(fastFailRes.headers["retry-after"]).toBeDefined();
    // Groq SDK must not be called while circuit is OPEN
    expect(mockGroqCreate.mock.calls.length).toBe(callsBeforeFastFail);
  });

  it("caches user chat context and Stellar balances in Valkey to avoid repeat DB/Horizon hits", async () => {
    // 1. User context caching in /api/chat
    mockSql.mockResolvedValue([]);
    mockGroqCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ kind: "advice", message: "Looking good." }) } }],
    });

    await server.inject({
      method: "POST",
      url: "/api/chat",
      cookies: { session: sessionCookie },
      payload: { message: "First" },
    });
    await server.inject({
      method: "POST",
      url: "/api/chat",
      cookies: { session: sessionCookie },
      payload: { message: "Second" },
    });

    // Only 2 SQL queries (txRows + ruleRows) from the first request; second hits Valkey cache
    expect(mockSql).toHaveBeenCalledTimes(2);

    // 2. Stellar balance caching in fetchAccountBalances
    mockHorizonAccountCall.mockResolvedValue({
      balances: [{ asset_type: "native", balance: "42.5000000" }],
    });

    const first = await fetchAccountBalances(PUBLIC_KEY);
    const second = await fetchAccountBalances(PUBLIC_KEY);
    expect(first).toEqual([{ asset: "XLM", balance: "42.5000000", isNative: true }]);
    expect(second).toEqual(first);
    expect(mockHorizonAccountCall).toHaveBeenCalledTimes(1);
  });

  it("isolates per-wallet rate-limit buckets for two users behind the same shared IP", async () => {
    const sharedIp = "203.0.113.42";
    const walletA = Keypair.random().publicKey();
    const walletB = Keypair.random().publicKey();

    const app = Fastify();
    await app.register(import("@fastify/jwt"), {
      secret: "test-jwt-secret",
      cookie: { cookieName: "session", signed: false },
    });
    await app.register(import("@fastify/cookie"));
    app.addHook("onRequest", populateUserFromSession);
    await app.register(import("@fastify/rate-limit"), {
      max: 2,
      timeWindow: "1 minute",
      keyGenerator: (request) => resolveRateLimitKey(request),
    });

    app.get("/api/rules", async (request) => ({
      wallet: (request as { user?: { publicKey?: string } }).user?.publicKey ?? null,
    }));
    await app.ready();

    const tokenA = app.jwt.sign({ id: "user-a", publicKey: walletA });
    const tokenB = app.jwt.sign({ id: "user-b", publicKey: walletB });

    try {
      // User A exhausts their 2-request quota from sharedIp
      const a1 = await app.inject({
        method: "GET",
        url: "/api/rules",
        remoteAddress: sharedIp,
        cookies: { session: tokenA },
      });
      const a2 = await app.inject({
        method: "GET",
        url: "/api/rules",
        remoteAddress: sharedIp,
        cookies: { session: tokenA },
      });
      const a3 = await app.inject({
        method: "GET",
        url: "/api/rules",
        remoteAddress: sharedIp,
        cookies: { session: tokenA },
      });

      expect(a1.statusCode).toBe(200);
      expect(a2.statusCode).toBe(200);
      expect(a3.statusCode).toBe(429);

      // User B behind the exact same IP still has their own independent wallet bucket
      const b1 = await app.inject({
        method: "GET",
        url: "/api/rules",
        remoteAddress: sharedIp,
        cookies: { session: tokenB },
      });
      expect(b1.statusCode).toBe(200);
      expect(b1.json()).toEqual({ wallet: walletB });

      // Invalid session cookie falls back cleanly to IP without throwing 500
      const invalid = await app.inject({
        method: "GET",
        url: "/api/rules",
        remoteAddress: "198.51.100.7",
        cookies: { session: "not-a-valid-jwt" },
      });
      expect(invalid.statusCode).toBe(200);
      expect(invalid.json()).toEqual({ wallet: null });
    } finally {
      await app.close();
    }
  });

  it("shares @fastify/rate-limit counters across multiple API replicas via Redis store", async () => {
    const sharedCounters = new Map<string, { value: number; pttl: number }>();

    const createMockIoredis = () => ({
      defineCommand: vi.fn(),
      rateLimit: (
        key: string,
        timeWindow: number,
        _max: number,
        _continueExceeding: boolean,
        _exponentialBackoff: boolean,
        cb?: (err: Error | null, res: [number, number]) => void,
      ) => {
        const current = sharedCounters.get(key);
        let result: [number, number];
        if (!current) {
          sharedCounters.set(key, { value: 1, pttl: timeWindow });
          result = [1, timeWindow];
        } else {
          current.value += 1;
          result = [current.value, current.pttl];
        }
        if (typeof cb === "function") {
          cb(null, result);
          return undefined;
        }
        return Promise.resolve(result);
      },
      quit: vi.fn(async () => "OK"),
    });

    const buildReplica = async () => {
      const app = Fastify();
      await app.register(import("@fastify/jwt"), {
        secret: "test-jwt-secret",
        cookie: { cookieName: "session", signed: false },
      });
      await app.register(import("@fastify/cookie"));
      app.addHook("onRequest", populateUserFromSession);
      await app.register(import("@fastify/rate-limit"), {
        redis: createMockIoredis() as any,
        nameSpace: "autopilot:rl:",
        max: 2,
        timeWindow: 60_000,
        keyGenerator: (request) => resolveRateLimitKey(request),
      });
      app.get("/api/rules", async () => ({ ok: true }));
      await app.ready();
      return app;
    };

    const replica1 = await buildReplica();
    const replica2 = await buildReplica();
    const wallet = Keypair.random().publicKey();
    const token = replica1.jwt.sign({ id: "shared-user", publicKey: wallet });

    try {
      const r1 = await replica1.inject({
        method: "GET",
        url: "/api/rules",
        cookies: { session: token },
      });
      const r2 = await replica2.inject({
        method: "GET",
        url: "/api/rules",
        cookies: { session: token },
      });
      const r3 = await replica1.inject({
        method: "GET",
        url: "/api/rules",
        cookies: { session: token },
      });

      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(200);
      expect(r3.statusCode).toBe(429);
    } finally {
      await replica1.close();
      await replica2.close();
    }
  });
});
