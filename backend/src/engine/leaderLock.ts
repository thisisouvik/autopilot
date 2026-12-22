import { randomUUID } from "node:crypto";
import IORedis from "ioredis";
import { createChildLogger } from "../lib/logger";

const log = createChildLogger("leaderLock");

export const DEFAULT_LEADER_LOCK_KEY = "autopilot:engine:leader";
export const DEFAULT_LEADER_TTL_MS = 20_000;
export const DEFAULT_RENEW_INTERVAL_MS = 6_000;
export const DEFAULT_RETRY_INTERVAL_MS = 5_000;

/**
 * Atomic Lua script: renew TTL only if the caller still owns the lock.
 * Returns 1 if renewed, 0 otherwise.
 */
export const RENEW_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;

/**
 * Atomic Lua script: delete lock only if the caller still owns it.
 * Returns 1 if deleted, 0 otherwise.
 */
export const RELEASE_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

export interface LeaderLockClient {
  set(
    key: string,
    value: string,
    pxToken: "PX",
    ttlMs: number,
    nxToken: "NX",
  ): Promise<string | null>;
  eval(
    script: string,
    numKeys: number,
    key: string,
    ...args: Array<string | number>
  ): Promise<unknown>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface LeaderLockOptions {
  key?: string;
  instanceId?: string;
  ttlMs?: number;
  renewIntervalMs?: number;
  retryIntervalMs?: number;
}

export interface LeaderLockCallbacks {
  onAcquired: () => void | Promise<void>;
  onLost?: () => void | Promise<void>;
}

/**
 * Create a dedicated TCP ioredis client for leader election from REDIS_URL.
 * Returns null if REDIS_URL is not configured.
 */
export function createRedisLeaderClient(
  redisUrl: string | undefined = process.env.REDIS_URL,
): LeaderLockClient | null {
  if (!redisUrl) return null;

  const client = new IORedis(redisUrl, {
    tls: redisUrl.startsWith("rediss://") ? {} : undefined,
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
    connectTimeout: 5_000,
  });

  client.on("error", (err: unknown) => {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Leader lock Redis client error",
    );
  });

  return client as unknown as LeaderLockClient;
}

/**
 * Distributed leader lock backed by Valkey/Redis atomic SET NX PX + Lua scripts.
 *
 * When `client` is null (local single-process dev without Redis), the instance
 * always acts as leader so existing no-Redis setups keep working.
 */
export class LeaderLock {
  readonly key: string;
  readonly instanceId: string;
  readonly ttlMs: number;
  readonly renewIntervalMs: number;
  readonly retryIntervalMs: number;

  private readonly client: LeaderLockClient | null;
  private leading = false;
  private stopped = false;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private callbacks: LeaderLockCallbacks | null = null;

  constructor(client: LeaderLockClient | null, options: LeaderLockOptions = {}) {
    this.client = client;
    this.key = options.key ?? DEFAULT_LEADER_LOCK_KEY;
    this.instanceId = options.instanceId ?? randomUUID();
    this.ttlMs = options.ttlMs ?? DEFAULT_LEADER_TTL_MS;
    this.renewIntervalMs = options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  }

  get isLeader(): boolean {
    return this.leading;
  }

  /**
   * Attempt to atomically acquire the leader lock via `SET key instanceId PX ttl NX`.
   */
  async tryAcquire(): Promise<boolean> {
    if (!this.client) {
      this.leading = true;
      return true;
    }

    try {
      const result = await this.client.set(
        this.key,
        this.instanceId,
        "PX",
        this.ttlMs,
        "NX",
      );
      const acquired = result === "OK";
      if (acquired) {
        this.leading = true;
      }
      return acquired;
    } catch (err) {
      log.warn(
        { key: this.key, err: err instanceof Error ? err.message : String(err) },
        "Failed to acquire leader lock",
      );
      return false;
    }
  }

  /**
   * Extend the lease TTL using an atomic Lua compare-and-expire script.
   * Returns `false` if another instance now owns the lock (or on error).
   */
  async renew(): Promise<boolean> {
    if (!this.client) {
      return this.leading;
    }

    try {
      const result = await this.client.eval(
        RENEW_LOCK_SCRIPT,
        1,
        this.key,
        this.instanceId,
        this.ttlMs,
      );
      const renewed = Number(result) === 1;
      if (!renewed) {
        this.leading = false;
      }
      return renewed;
    } catch (err) {
      log.warn(
        { key: this.key, err: err instanceof Error ? err.message : String(err) },
        "Failed to renew leader lock",
      );
      this.leading = false;
      return false;
    }
  }

  /**
   * Release the lock safely using an atomic Lua compare-and-delete script
   * so a worker can never delete a lock owned by another instance.
   */
  async release(): Promise<boolean> {
    const wasLeader = this.leading;
    this.leading = false;

    if (!this.client) {
      return wasLeader;
    }

    try {
      const result = await this.client.eval(
        RELEASE_LOCK_SCRIPT,
        1,
        this.key,
        this.instanceId,
      );
      return Number(result) === 1;
    } catch (err) {
      log.warn(
        { key: this.key, err: err instanceof Error ? err.message : String(err) },
        "Failed to release leader lock",
      );
      return false;
    }
  }

  private clearTimers(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private async becomeLeader(): Promise<void> {
    if (this.stopped) return;
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }

    log.info({ key: this.key, instanceId: this.instanceId, ttlMs: this.ttlMs }, "Acquired leader lock");

    if (this.client) {
      this.renewTimer = setInterval(() => {
        void this.handleRenewalTick();
      }, this.renewIntervalMs);
    }

    if (this.callbacks?.onAcquired) {
      await this.callbacks.onAcquired();
    }
  }

  private async handleRenewalTick(): Promise<void> {
    if (this.stopped || !this.leading) return;

    const renewed = await this.renew();
    if (!renewed && !this.stopped) {
      log.warn({ key: this.key, instanceId: this.instanceId }, "Lost leader lock — stepping down to standby");
      if (this.renewTimer) {
        clearInterval(this.renewTimer);
        this.renewTimer = null;
      }
      if (this.callbacks?.onLost) {
        await this.callbacks.onLost();
      }
      this.startStandbyRetry();
    }
  }

  private startStandbyRetry(): void {
    if (this.stopped || this.retryTimer || !this.client) return;

    this.retryTimer = setInterval(() => {
      if (this.stopped || this.leading) return;
      void this.tryAcquire().then((acquired) => {
        if (acquired) {
          void this.becomeLeader();
        }
      });
    }, this.retryIntervalMs);
  }

  /**
   * Start leader election with automatic lease renewal and standby failover.
   * Returns a graceful shutdown function that clears timers and safely releases the lock.
   */
  async start(callbacks: LeaderLockCallbacks): Promise<() => Promise<void>> {
    this.stopped = false;
    this.callbacks = callbacks;

    const acquired = await this.tryAcquire();
    if (acquired) {
      await this.becomeLeader();
    } else {
      log.info(
        { key: this.key, instanceId: this.instanceId, retryIntervalMs: this.retryIntervalMs },
        "Leader lock held by another worker — running in standby mode",
      );
      this.startStandbyRetry();
    }

    return async () => {
      if (this.stopped) return;
      this.stopped = true;
      const wasLeader = this.leading;
      this.clearTimers();

      if (wasLeader && this.callbacks?.onLost) {
        try {
          await this.callbacks.onLost();
        } catch (err) {
          log.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "Error in leader onLost cleanup",
          );
        }
      }

      await this.release();
      log.info({ key: this.key, instanceId: this.instanceId }, "Leader lock stopped");
    };
  }
}
