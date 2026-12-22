// @ts-nocheck
import { Redis } from "@upstash/redis";
import IORedis from "ioredis";
import { createChildLogger } from "./logger";

const log = createChildLogger("redis");

export interface RedisSetOptions {
  ex?: number;
  px?: number;
  nx?: boolean;
}

export interface RedisPipeline {
  incrby(key: string, amount: number): RedisPipeline;
  decrby(key: string, amount: number): RedisPipeline;
  expire(key: string, seconds: number): RedisPipeline;
  exec(): Promise<unknown[]>;
}

/**
 * Unified Redis/Valkey adapter interface shared across TCP `ioredis`
 * (self-hosted Valkey 8 / Redis) and REST `@upstash/redis`.
 */
export interface RedisClient {
  readonly driver: "ioredis" | "upstash";
  get<T = string>(key: string): Promise<T | null>;
  set(key: string, value: string, opts?: RedisSetOptions): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  incrby(key: string, amount: number): Promise<number>;
  decrby(key: string, amount: number): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  ping(): Promise<string>;
  eval<T = unknown>(
    script: string,
    keys: string[],
    args: Array<string | number>,
  ): Promise<T>;
  pipeline(): RedisPipeline;
}

/**
 * Wrap a TCP `ioredis` client behind the unified `RedisClient` interface.
 */
export function createIoRedisAdapter(client: IORedis): RedisClient {
  return {
    driver: "ioredis",
    async get<T = string>(key: string): Promise<T | null> {
      const val = await client.get(key);
      return (val === null || val === undefined ? null : val) as T | null;
    },
    async set(key: string, value: string, opts?: RedisSetOptions): Promise<string | null> {
      const args: Array<string | number> = [];
      if (opts?.px !== undefined) {
        args.push("PX", opts.px);
      } else if (opts?.ex !== undefined) {
        args.push("EX", opts.ex);
      }
      if (opts?.nx) {
        args.push("NX");
      }
      if (args.length === 0) {
        return await client.set(key, value);
      }
      return await (client.set as any)(key, value, ...args);
    },
    async del(...keys: string[]): Promise<number> {
      if (keys.length === 0) return 0;
      return await client.del(...keys);
    },
    async incr(key: string): Promise<number> {
      return await client.incr(key);
    },
    async incrby(key: string, amount: number): Promise<number> {
      return await client.incrby(key, amount);
    },
    async decrby(key: string, amount: number): Promise<number> {
      return await client.decrby(key, amount);
    },
    async expire(key: string, seconds: number): Promise<number> {
      return await client.expire(key, seconds);
    },
    async ping(): Promise<string> {
      return await client.ping();
    },
    async eval<T = unknown>(
      script: string,
      keys: string[],
      args: Array<string | number>,
    ): Promise<T> {
      return (await client.eval(script, keys.length, ...keys, ...args)) as T;
    },
    pipeline(): RedisPipeline {
      const pipe = client.pipeline();
      const adapter: RedisPipeline = {
        incrby(key: string, amount: number) {
          pipe.incrby(key, amount);
          return adapter;
        },
        decrby(key: string, amount: number) {
          pipe.decrby(key, amount);
          return adapter;
        },
        expire(key: string, seconds: number) {
          pipe.expire(key, seconds);
          return adapter;
        },
        async exec() {
          const results = await pipe.exec();
          if (!Array.isArray(results)) return [];
          return results.map(([err, value]) => {
            if (err) throw err;
            return value;
          });
        },
      };
      return adapter;
    },
  };
}

/**
 * Wrap an `@upstash/redis` REST client behind the unified `RedisClient` interface.
 */
export function createUpstashAdapter(client: Redis): RedisClient {
  return {
    driver: "upstash",
    async get<T = string>(key: string): Promise<T | null> {
      const val = await client.get<T>(key);
      return val === undefined ? null : val;
    },
    async set(key: string, value: string, opts?: RedisSetOptions): Promise<string | null> {
      if (!opts) {
        return (await client.set(key, value)) as string | null;
      }
      return (await client.set(key, value, opts as any)) as string | null;
    },
    async del(...keys: string[]): Promise<number> {
      if (keys.length === 0) return 0;
      return await client.del(...keys);
    },
    async incr(key: string): Promise<number> {
      return await client.incr(key);
    },
    async incrby(key: string, amount: number): Promise<number> {
      return await client.incrby(key, amount);
    },
    async decrby(key: string, amount: number): Promise<number> {
      return await client.decrby(key, amount);
    },
    async expire(key: string, seconds: number): Promise<number> {
      return await client.expire(key, seconds);
    },
    async ping(): Promise<string> {
      return await client.ping();
    },
    async eval<T = unknown>(
      script: string,
      keys: string[],
      args: Array<string | number>,
    ): Promise<T> {
      return (await client.eval(script, keys, args)) as T;
    },
    pipeline(): RedisPipeline {
      const pipe = client.pipeline();
      const adapter: RedisPipeline = {
        incrby(key: string, amount: number) {
          pipe.incrby(key, amount);
          return adapter;
        },
        decrby(key: string, amount: number) {
          pipe.decrby(key, amount);
          return adapter;
        },
        expire(key: string, seconds: number) {
          pipe.expire(key, seconds);
          return adapter;
        },
        async exec() {
          return await pipe.exec();
        },
      };
      return adapter;
    },
  };
}

let _client: RedisClient | null = null;
let _ioredis: IORedis | null = null;

/**
 * Override the cached Redis/Valkey client (intended for unit tests).
 */
export function setRedisClientForTest(client: RedisClient | null): void {
  _client = client;
}

/**
 * Return the unified Redis/Valkey client:
 *   1. Prioritize TCP `REDIS_URL` via `ioredis` (self-hosted Valkey 8 / Redis).
 *   2. Automatically fall back to `@upstash/redis` when REST env vars are provided.
 *   3. Return `null` if neither is configured (graceful local/test fallback).
 */
export function getRedis(): RedisClient | null {
  if (_client) return _client;

  if (process.env.REDIS_URL) {
    const url = process.env.REDIS_URL;
    _ioredis = new IORedis(url, {
      tls: url.startsWith("rediss://") ? {} : undefined,
      maxRetriesPerRequest: 2,
      enableReadyCheck: false,
      connectTimeout: 5_000,
    });
    _ioredis.on("error", (err) => {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Valkey/ioredis client error",
      );
    });
    _client = createIoRedisAdapter(_ioredis);
    log.info({ driver: "ioredis" }, "Initialized TCP Valkey/Redis client");
    return _client;
  }

  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    const restClient = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL,
      token: process.env.UPSTASH_REDIS_REST_TOKEN,
    });
    _client = createUpstashAdapter(restClient);
    log.info({ driver: "upstash" }, "Initialized Upstash REST Redis fallback client");
    return _client;
  }

  return null;
}

/**
 * Reset cached client instances (useful for tests or graceful shutdown).
 */
export async function closeRedis(): Promise<void> {
  const io = _ioredis;
  _ioredis = null;
  _client = null;
  if (io) {
    try {
      await io.quit();
    } catch {
      io.disconnect();
    }
  }
}

/**
 * Rate limit check using a Redis/Valkey sliding-window counter.
 * Combines the current and previous fixed windows weighted by elapsed time
 * so bursts across window boundaries cannot double the allowed quota.
 */
export async function checkRateLimit(
  key: string,
  maxRequests = 100,
  windowSecs = 60
): Promise<{ allowed: boolean; remaining: number; retryAfterSeconds: number }> {
  const redis = getRedis();

  // If Redis not configured, always allow (fallback)
  if (!redis) return { allowed: true, remaining: maxRequests, retryAfterSeconds: 0 };

  const nowMs = Date.now();
  const windowMs = windowSecs * 1000;
  const currentWindow = Math.floor(nowMs / windowMs);
  const elapsedInWindowMs = nowMs % windowMs;
  const prevWeight = (windowMs - elapsedInWindowMs) / windowMs;

  const currentKey = `rl:${key}:${currentWindow}`;
  const prevKey = `rl:${key}:${currentWindow - 1}`;

  const [rawPrevCount, currCount] = await Promise.all([
    redis.get<number | string>(prevKey),
    redis.incr(currentKey),
  ]);

  if (currCount === 1) {
    await redis.expire(currentKey, windowSecs * 2);
  }

  const prevCount =
    rawPrevCount === null || rawPrevCount === undefined
      ? 0
      : Number(rawPrevCount) || 0;

  const weightedCount = prevCount * prevWeight + currCount;
  const allowed = weightedCount <= maxRequests;
  const remaining = Math.max(0, Math.floor(maxRequests - weightedCount));
  const retryAfterSeconds = allowed
    ? 0
    : Math.max(1, Math.ceil((windowMs - elapsedInWindowMs) / 1000));

  return { allowed, remaining, retryAfterSeconds };
}

/**
 * Store the Horizon cursor position for a wallet address.
 * Used by the automation worker to resume from where it left off.
 */
export async function saveHorizonCursor(publicKey: string, cursor: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  await redis.set(`horizon:cursor:${publicKey}`, cursor, { ex: 60 * 60 * 24 * 7 }); // 7 days TTL
}

export async function getHorizonCursor(publicKey: string): Promise<string | null> {
  const redis = getRedis();
  if (!redis) return null;
  return await redis.get<string>(`horizon:cursor:${publicKey}`);
}

/**
 * Store the latest synced Soroban ledger sequence.
 * Used by the Soroban event poller to resume after restarts.
 */
export async function saveSorobanLedger(key: string, ledger: number): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  await redis.set(`soroban:ledger:${key}`, ledger.toString(), { ex: 60 * 60 * 24 * 7 });
}

export async function getSorobanLedger(key: string): Promise<number | null> {
  const redis = getRedis();
  if (!redis) return null;
  const val = await redis.get<string | number>(`soroban:ledger:${key}`);
  if (val === null || val === undefined) return null;
  return typeof val === "number" ? val : parseInt(val, 10);
}

/**
 * Check if Redis is actively configured
 */
export function isRedisAvailable(): boolean {
  return getRedis() !== null;
}

/**
 * Cache any value with a TTL (useful for balance caching, etc.)
 */
export async function cacheSet(key: string, value: unknown, ttlSecs = 30): Promise<void> {
  try {
    const redis = getRedis();
    if (!redis) return;
    await redis.set(key, JSON.stringify(value), { ex: ttlSecs });
  } catch (err) {
    log.warn({ key, err: err instanceof Error ? err.message : String(err) }, "Redis cacheSet failed");
  }
}

export async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    const redis = getRedis();
    if (!redis) return null;
    const val = await redis.get<string>(key);
    if (!val) return null;
    return typeof val === "string" ? (JSON.parse(val) as T) : (val as T);
  } catch {
    return null;
  }
}

export async function cacheDel(key: string): Promise<void> {
  try {
    const redis = getRedis();
    if (!redis) return;
    await redis.del(key);
  } catch (err) {
    log.warn({ key, err: err instanceof Error ? err.message : String(err) }, "Redis cacheDel failed");
  }
}
