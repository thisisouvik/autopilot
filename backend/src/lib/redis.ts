// @ts-nocheck
import { Redis } from "@upstash/redis";
import IORedis from "ioredis";
import { createChildLogger } from "./logger";

const log = createChildLogger("redis");

let _redis: Redis | null = null;
let _ioredis: IORedis | null = null;

/**
 * Shared TCP ioredis client for Valkey/Redis-backed plugins (e.g. @fastify/rate-limit).
 * Returns null when REDIS_URL is not configured so local/test runs fall back gracefully.
 */
export function getIoredisClient(): IORedis | null {
  const url = process.env.REDIS_URL;
  if (!url) {
    return null;
  }

  if (!_ioredis) {
    _ioredis = new IORedis(url, {
      tls: url.startsWith("rediss://") ? {} : undefined,
      maxRetriesPerRequest: 1,
      enableReadyCheck: false,
      enableOfflineQueue: false,
      connectTimeout: 5_000,
    });

    _ioredis.on("error", (err) => {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Valkey/ioredis client error",
      );
    });
  }

  return _ioredis;
}

/**
 * Cleanly close the shared TCP ioredis client during graceful shutdown.
 */
export async function closeIoredisClient(): Promise<void> {
  if (!_ioredis) return;
  const client = _ioredis;
  _ioredis = null;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}

export function getRedis(): Redis | null {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    // Redis not configured — return null and fall back to in-memory
    return null;
  }

  if (!_redis) {
    _redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL,
      token: process.env.UPSTASH_REDIS_REST_TOKEN,
    });
  }

  return _redis;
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

