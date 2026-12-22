import * as redisLib from "./redis";

/**
 * Safely read a JSON-serialized value from Valkey/Redis.
 * Guards against partial module mocks in unit tests.
 */
export async function safeCacheGet<T>(key: string): Promise<T | null> {
  if (typeof redisLib.cacheGet !== "function") {
    return null;
  }
  return redisLib.cacheGet<T>(key);
}

/**
 * Safely write a JSON-serialized value to Valkey/Redis with a TTL in seconds.
 * Guards against partial module mocks in unit tests.
 */
export async function safeCacheSet(
  key: string,
  value: unknown,
  ttlSecs: number,
): Promise<void> {
  if (typeof redisLib.cacheSet !== "function") {
    return;
  }
  await redisLib.cacheSet(key, value, ttlSecs);
}

/**
 * Safely delete a key from Valkey/Redis.
 * Guards against partial module mocks in unit tests.
 */
export async function safeCacheDel(key: string): Promise<void> {
  if (typeof redisLib.cacheDel !== "function") {
    return;
  }
  await redisLib.cacheDel(key);
}
