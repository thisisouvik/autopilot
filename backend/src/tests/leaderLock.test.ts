import { describe, it, expect, vi, afterEach } from "vitest";
import {
  LeaderLock,
  RELEASE_LOCK_SCRIPT,
  RENEW_LOCK_SCRIPT,
  type LeaderLockClient,
} from "../engine/leaderLock";

function createMockLockStore() {
  const entries = new Map<string, { value: string; expiresAt: number }>();

  const prune = (key: string) => {
    const entry = entries.get(key);
    if (entry && Date.now() >= entry.expiresAt) {
      entries.delete(key);
    }
  };

  const client: LeaderLockClient = {
    async set(key, value, pxToken, ttlMs, nxToken) {
      prune(key);
      if (pxToken !== "PX" || nxToken !== "NX") {
        throw new Error("Expected PX and NX options");
      }
      if (entries.has(key)) return null;
      entries.set(key, { value, expiresAt: Date.now() + ttlMs });
      return "OK";
    },
    async eval(script, _numKeys, key, ...args) {
      prune(key);
      const entry = entries.get(key);
      const ownerId = String(args[0]);

      if (script === RENEW_LOCK_SCRIPT) {
        if (!entry || entry.value !== ownerId) return 0;
        const ttlMs = Number(args[1]);
        entry.expiresAt = Date.now() + ttlMs;
        return 1;
      }

      if (script === RELEASE_LOCK_SCRIPT) {
        if (!entry || entry.value !== ownerId) return 0;
        entries.delete(key);
        return 1;
      }

      throw new Error("Unexpected Lua script");
    },
  };

  return { client, entries };
}

describe("Distributed Leader Lock (Issue #215)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("acquires the lock and blocks concurrent contenders", async () => {
    const { client } = createMockLockStore();
    const leader = new LeaderLock(client, { instanceId: "worker-1", ttlMs: 15_000 });
    const standby = new LeaderLock(client, { instanceId: "worker-2", ttlMs: 15_000 });

    expect(await leader.tryAcquire()).toBe(true);
    expect(leader.isLeader).toBe(true);

    expect(await standby.tryAcquire()).toBe(false);
    expect(standby.isLeader).toBe(false);
  });

  it("renews lease only for the lock owner", async () => {
    vi.useFakeTimers();
    const { client, entries } = createMockLockStore();
    const leader = new LeaderLock(client, { instanceId: "worker-1", ttlMs: 10_000 });
    const other = new LeaderLock(client, { instanceId: "worker-2", ttlMs: 10_000 });

    await leader.tryAcquire();
    const initialExpiry = entries.get(leader.key)!.expiresAt;

    vi.advanceTimersByTime(4_000);

    // Non-owner cannot renew
    expect(await other.renew()).toBe(false);
    expect(entries.get(leader.key)!.expiresAt).toBe(initialExpiry);

    // Owner extends TTL
    expect(await leader.renew()).toBe(true);
    expect(entries.get(leader.key)!.expiresAt).toBeGreaterThan(initialExpiry);
  });

  it("safely releases only when called by the lock owner (Lua check-and-delete)", async () => {
    const { client } = createMockLockStore();
    const leader = new LeaderLock(client, { instanceId: "worker-1", ttlMs: 15_000 });
    const impostor = new LeaderLock(client, { instanceId: "worker-2", ttlMs: 15_000 });

    await leader.tryAcquire();

    // Another worker cannot release leader's lock
    expect(await impostor.release()).toBe(false);
    expect(await impostor.tryAcquire()).toBe(false);

    // Owner releases lock; standby can now acquire
    expect(await leader.release()).toBe(true);
    expect(leader.isLeader).toBe(false);
    expect(await impostor.tryAcquire()).toBe(true);
    expect(impostor.isLeader).toBe(true);
  });

  it("promotes standby worker automatically after leader crash & TTL expiry", async () => {
    vi.useFakeTimers();
    const { client } = createMockLockStore();

    const crashedLeader = new LeaderLock(client, {
      instanceId: "worker-1",
      ttlMs: 10_000,
      renewIntervalMs: 3_000,
      retryIntervalMs: 2_000,
    });
    const standby = new LeaderLock(client, {
      instanceId: "worker-2",
      ttlMs: 10_000,
      renewIntervalMs: 3_000,
      retryIntervalMs: 2_000,
    });

    const onAcquiredStandby = vi.fn();

    // Leader acquires without calling stop (simulating crash)
    expect(await crashedLeader.tryAcquire()).toBe(true);

    const stopStandby = await standby.start({ onAcquired: onAcquiredStandby });
    expect(standby.isLeader).toBe(false);
    expect(onAcquiredStandby).not.toHaveBeenCalled();

    // Advance past TTL so standby retry acquires leadership
    await vi.advanceTimersByTimeAsync(12_000);
    expect(standby.isLeader).toBe(true);
    expect(onAcquiredStandby).toHaveBeenCalledTimes(1);

    await stopStandby();
  });

  it("steps down cleanly when lease is lost during renewal", async () => {
    vi.useFakeTimers();
    const { client, entries } = createMockLockStore();
    const worker1 = new LeaderLock(client, {
      instanceId: "worker-1",
      ttlMs: 10_000,
      renewIntervalMs: 2_000,
      retryIntervalMs: 5_000,
    });

    const onLost = vi.fn();
    const stop = await worker1.start({ onAcquired: vi.fn(), onLost });
    expect(worker1.isLeader).toBe(true);

    // Simulate another worker taking over the key externally
    entries.set(worker1.key, { value: "worker-other", expiresAt: Date.now() + 20_000 });

    await vi.advanceTimersByTimeAsync(2_100);
    expect(worker1.isLeader).toBe(false);
    expect(onLost).toHaveBeenCalledTimes(1);

    await stop();
  });

  it("grants leadership immediately when Redis client is unavailable (no-Redis dev mode)", async () => {
    const lock = new LeaderLock(null, { instanceId: "local-dev" });
    const onAcquired = vi.fn();
    const onLost = vi.fn();

    const stop = await lock.start({ onAcquired, onLost });
    expect(lock.isLeader).toBe(true);
    expect(onAcquired).toHaveBeenCalledTimes(1);

    await stop();
    expect(lock.isLeader).toBe(false);
    expect(onLost).toHaveBeenCalledTimes(1);
  });
});
