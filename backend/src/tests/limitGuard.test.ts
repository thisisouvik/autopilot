// @ts-nocheck
import { describe, it, expect, beforeEach, vi } from "vitest";

const store = new Map<string, number>();
let mockRedisAvailable = true;
let mockRedisThrows = false;

const mockRedis = {
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  incrby: vi.fn(async (key: string, amount: number) => {
    if (mockRedisThrows) throw new Error("Connection timed out");
    const current = store.get(key) ?? 0;
    const updated = current + amount;
    store.set(key, updated);
    return updated;
  }),
  decrby: vi.fn(async (key: string, amount: number) => {
    if (mockRedisThrows) throw new Error("Connection timed out");
    const current = store.get(key) ?? 0;
    const updated = current - amount;
    store.set(key, updated);
    return updated;
  }),
  expire: vi.fn(async () => 1),
  pipeline: () => ({
    incrby: (key: string, amount: number) => {
      const current = store.get(key) ?? 0;
      store.set(key, current + amount);
      return {
        expire: () => ({
          exec: async () => [store.get(key), 1],
        }),
      };
    },
  }),
};

vi.mock("../lib/redis", () => ({
  getRedis: () => (mockRedisAvailable ? mockRedis : null),
}));

import {
  checkSpendingLimit,
  rollbackSpend,
  recordSpend,
  getCurrentSpend,
} from "../engine/limitGuard";

describe("Spending Limit Guard (Fail-Closed & TOCTOU Prevention)", () => {
  const USER_ID = "user-123-uuid";

  beforeEach(() => {
    store.clear();
    mockRedisAvailable = true;
    mockRedisThrows = false;
    vi.clearAllMocks();
  });

  describe("Fail-Closed on Redis Outage", () => {
    it("fails closed when user has a daily limit and Redis is unavailable", async () => {
      mockRedisAvailable = false;
      const res = await checkSpendingLimit(USER_ID, 10, 50, null);

      expect(res.allowed).toBe(false);
      expect(res.reason).toContain("unreachable");
      expect(res.reserved).toBe(false);
    });

    it("fails closed when user has a weekly limit and Redis is unavailable", async () => {
      mockRedisAvailable = false;
      const res = await checkSpendingLimit(USER_ID, 10, null, 100);

      expect(res.allowed).toBe(false);
      expect(res.reason).toContain("unreachable");
      expect(res.reserved).toBe(false);
    });

    it("fails closed when Redis throws an unexpected runtime error during limit check", async () => {
      mockRedisThrows = true;
      const res = await checkSpendingLimit(USER_ID, 10, 50, null);

      expect(res.allowed).toBe(false);
      expect(res.reason).toContain("failing closed");
      expect(res.reserved).toBe(false);
    });

    it("permits transaction when user has NO limits configured even if Redis is unavailable", async () => {
      mockRedisAvailable = false;
      const res = await checkSpendingLimit(USER_ID, 50, null, null);

      expect(res.allowed).toBe(true);
      expect(res.reserved).toBe(false);
    });
  });

  describe("Atomic Reservation and Spend Enforcement", () => {
    it("allows spend and atomically reserves when within daily limit", async () => {
      const res = await checkSpendingLimit(USER_ID, 20, 50, null);

      expect(res.allowed).toBe(true);
      expect(res.reserved).toBe(true);

      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendXLM).toBe(20);
    });

    it("blocks spend and rolls back reservation atomically when daily limit would be exceeded", async () => {
      // First spend: 30 XLM (limit: 50 XLM)
      const first = await checkSpendingLimit(USER_ID, 30, 50, null);
      expect(first.allowed).toBe(true);

      // Second spend: 25 XLM (30 + 25 = 55 > 50)
      const second = await checkSpendingLimit(USER_ID, 25, 50, null);
      expect(second.allowed).toBe(false);
      expect(second.reason).toContain("Daily limit of 50 XLM reached");

      // Verify rollback occurred: cumulative spend remains 30, not 55
      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendXLM).toBe(30);

      // Subsequent valid spend of 20 XLM (30 + 20 = 50 <= 50) succeeds
      const third = await checkSpendingLimit(USER_ID, 20, 50, null);
      expect(third.allowed).toBe(true);

      const finalSpend = await getCurrentSpend(USER_ID);
      expect(finalSpend.dailySpendXLM).toBe(50);
    });

    it("blocks spend and rolls back when weekly limit is exceeded", async () => {
      // User with 100 XLM weekly limit
      const first = await checkSpendingLimit(USER_ID, 70, null, 100);
      expect(first.allowed).toBe(true);

      // Second spend: 40 XLM (70 + 40 = 110 > 100)
      const second = await checkSpendingLimit(USER_ID, 40, null, 100);
      expect(second.allowed).toBe(false);
      expect(second.reason).toContain("Weekly limit of 100 XLM reached");

      const spend = await getCurrentSpend(USER_ID);
      expect(spend.weeklySpendXLM).toBe(70);
    });
  });

  describe("Rollback on Transaction Failure", () => {
    it("releases reserved spend if caller invokes rollbackSpend", async () => {
      const check = await checkSpendingLimit(USER_ID, 15, 50, null);
      expect(check.allowed).toBe(true);

      let spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendXLM).toBe(15);

      // Simulate transaction failure -> trigger rollback
      await rollbackSpend(USER_ID, 15);

      spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendXLM).toBe(0);
    });
  });

  describe("TOCTOU Race Condition Prevention", () => {
    it("prevents concurrent requests from overspending the limit", async () => {
      const dailyLimit = 50;

      // Two concurrent requests of 30 XLM each against 50 XLM limit
      const [res1, res2] = await Promise.all([
        checkSpendingLimit(USER_ID, 30, dailyLimit, null),
        checkSpendingLimit(USER_ID, 30, dailyLimit, null),
      ]);

      // Exactly one must succeed and one must be blocked
      const successCount = [res1, res2].filter((r) => r.allowed).length;
      const blockedCount = [res1, res2].filter((r) => !r.allowed).length;

      expect(successCount).toBe(1);
      expect(blockedCount).toBe(1);

      // Cumulative spend must equal 30, never 60
      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendXLM).toBe(30);
    });
  });

  describe("BigInt Base-Unit Precision (Issue #223)", () => {
    it("avoids IEEE-754 drift on 0.1 + 0.1 + 0.1 === 0.3 boundary", async () => {
      // In IEEE-754 float math, 0.1 + 0.1 + 0.1 === 0.30000000000000004 > 0.3.
      // Pure BigInt stroop math must allow all three 0.1 XLM spends and block +1 stroop.
      const r1 = await checkSpendingLimit(USER_ID, "0.1", "0.3", null);
      const r2 = await checkSpendingLimit(USER_ID, "0.1", "0.3", null);
      const r3 = await checkSpendingLimit(USER_ID, "0.1", "0.3", null);
      expect(r1.allowed).toBe(true);
      expect(r2.allowed).toBe(true);
      expect(r3.allowed).toBe(true);

      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendBaseUnits).toBe(3_000_000n);
      expect(spend.dailySpendFormatted).toBe("0.3000000");

      // One extra dust stroop (0.0000001) must be blocked cleanly and rolled back
      const r4 = await checkSpendingLimit(USER_ID, "0.0000001", "0.3", null);
      expect(r4.allowed).toBe(false);
      expect(r4.reason).toContain("Daily limit of 0.3 XLM reached");
      expect(r4.reason).toContain("attempted 0.0000001 XLM");

      const afterRollback = await getCurrentSpend(USER_ID);
      expect(afterRollback.dailySpendBaseUnits).toBe(3_000_000n);
    });

    it("enforces exact 1-stroop dust amounts and pre-scaled BigInt limits", async () => {
      // Limit of 2 stroops (0.0000002 XLM)
      const r1 = await checkSpendingLimit(USER_ID, 1n, 2n, null);
      const r2 = await checkSpendingLimit(USER_ID, 1n, 2n, null);
      const r3 = await checkSpendingLimit(USER_ID, 1n, 2n, null);

      expect(r1.allowed).toBe(true);
      expect(r2.allowed).toBe(true);
      expect(r3.allowed).toBe(false);

      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendBaseUnits).toBe(2n);
      expect(spend.dailySpendFormatted).toBe("0.0000002");

      await rollbackSpend(USER_ID, 1n);
      const afterRollback = await getCurrentSpend(USER_ID);
      expect(afterRollback.dailySpendBaseUnits).toBe(1n);
    });

    it("tracks exact 19.99 XLM without 19.99 * 10_000_000 float drift", async () => {
      const res = await checkSpendingLimit(USER_ID, "19.99", "19.99", null);
      expect(res.allowed).toBe(true);

      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendBaseUnits).toBe(199_900_000n);
      expect(spend.dailySpendFormatted).toBe("19.9900000");
    });

    it("fails closed if a base-unit amount exceeds Redis safe-integer range", async () => {
      // 18-decimal huge value > Number.MAX_SAFE_INTEGER
      const res = await checkSpendingLimit(
        USER_ID,
        100_000_000_000_000_000_000n,
        200_000_000_000_000_000_000n,
        null,
        18
      );
      expect(res.allowed).toBe(false);
      expect(res.reserved).toBe(false);
      expect(res.reason).toContain("failing closed");
    });
  });

  describe("Malformed Limit Inputs & Error Rollback Resilience", () => {
    it("fails closed without throwing when dailyLimit or weeklyLimit is malformed", async () => {
      const r1 = await checkSpendingLimit(USER_ID, 10, "invalid", null);
      expect(r1.allowed).toBe(false);
      expect(r1.reserved).toBe(false);
      expect(r1.reason).toContain("failing closed");
      expect(mockRedis.incrby).not.toHaveBeenCalled();

      const r2 = await checkSpendingLimit(USER_ID, 10, null, "not-a-number");
      expect(r2.allowed).toBe(false);
      expect(r2.reserved).toBe(false);
      expect(r2.reason).toContain("failing closed");
      expect(mockRedis.incrby).not.toHaveBeenCalled();

      const r3 = await checkSpendingLimit(USER_ID, 10, Number.NaN, null);
      expect(r3.allowed).toBe(false);
      expect(r3.reserved).toBe(false);
      expect(mockRedis.incrby).not.toHaveBeenCalled();

      mockRedisAvailable = false;
      const r4 = await checkSpendingLimit(USER_ID, 10, "invalid", null);
      expect(r4.allowed).toBe(false);
      expect(r4.reserved).toBe(false);
      expect(r4.reason).toContain("unreachable");
    });

    it("fails closed and rolls back incrby delta when parseRedisBigInt throws RangeError", async () => {
      // Seed prior spend of 5 XLM
      const prior = await checkSpendingLimit(USER_ID, 5, 50, 100);
      expect(prior.allowed).toBe(true);
      vi.clearAllMocks();

      // Simulate Redis returning an unsafe integer (> MAX_SAFE_INTEGER) after incrementing store
      mockRedis.incrby.mockImplementation(async (key: string, amount: number) => {
        const current = store.get(key) ?? 0;
        store.set(key, current + amount);
        return Number.MAX_SAFE_INTEGER + 1;
      });

      const res = await checkSpendingLimit(USER_ID, 10, 50, 100);
      expect(res.allowed).toBe(false);
      expect(res.reserved).toBe(false);
      expect(res.reason).toContain("Unsafe integer counter");

      // Both incremented keys must be rolled back to prior 5 XLM spend
      expect(mockRedis.decrby).toHaveBeenCalledTimes(2);
      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendXLM).toBe(5);
      expect(spend.weeklySpendXLM).toBe(5);

      // Restore default mock implementation
      mockRedis.incrby.mockImplementation(async (key: string, amount: number) => {
        if (mockRedisThrows) throw new Error("Connection timed out");
        const current = store.get(key) ?? 0;
        const updated = current + amount;
        store.set(key, updated);
        return updated;
      });
    });

    it("rolls back only the incremented key on partial incrby failure", async () => {
      // Seed prior spend of 5 XLM
      await checkSpendingLimit(USER_ID, 5, 50, 100);
      vi.clearAllMocks();

      // Daily incrby succeeds; weekly incrby rejects
      mockRedis.incrby
        .mockImplementationOnce(async (key: string, amount: number) => {
          const current = store.get(key) ?? 0;
          const updated = current + amount;
          store.set(key, updated);
          return updated;
        })
        .mockImplementationOnce(async () => {
          throw new Error("Weekly shard timeout");
        });

      const res = await checkSpendingLimit(USER_ID, 10, 50, 100);
      expect(res.allowed).toBe(false);
      expect(res.reserved).toBe(false);
      expect(res.reason).toContain("Weekly shard timeout");

      // Only daily key was incremented, so only daily key should be rolled back
      expect(mockRedis.decrby).toHaveBeenCalledTimes(1);
      expect(mockRedis.decrby.mock.calls[0][0]).toContain(":daily:");

      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendXLM).toBe(5);
      expect(spend.weeklySpendXLM).toBe(5);

      // Restore default mock implementation
      mockRedis.incrby.mockImplementation(async (key: string, amount: number) => {
        if (mockRedisThrows) throw new Error("Connection timed out");
        const current = store.get(key) ?? 0;
        const updated = current + amount;
        store.set(key, updated);
        return updated;
      });
    });

    it("rolls back both keys when redis.expire throws after incrby succeeds", async () => {
      mockRedis.expire.mockRejectedValueOnce(new Error("Expire failed"));

      const res = await checkSpendingLimit(USER_ID, 10, 50, 100);
      expect(res.allowed).toBe(false);
      expect(res.reserved).toBe(false);
      expect(res.reason).toContain("Expire failed");

      expect(mockRedis.decrby).toHaveBeenCalledTimes(2);
      const spend = await getCurrentSpend(USER_ID);
      expect(spend.dailySpendXLM).toBe(0);
      expect(spend.weeklySpendXLM).toBe(0);
    });

    it("never throws if rollback itself fails during error handling", async () => {
      mockRedis.expire.mockRejectedValueOnce(new Error("Expire failed"));
      mockRedis.decrby.mockRejectedValueOnce(new Error("Rollback failed"));

      const res = await checkSpendingLimit(USER_ID, 10, 50, 100);
      expect(res.allowed).toBe(false);
      expect(res.reserved).toBe(false);
      expect(res.reason).toContain("Expire failed");
    });
  });
});
