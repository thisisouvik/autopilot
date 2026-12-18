/**
 * Spending Limit Guard
 *
 * Uses Redis INCRBY + EXPIRE to track cumulative spend per user
 * within a rolling daily / weekly window.
 *
 * Key pattern: limit:{userId}:daily:{YYYY-MM-DD}
 *              limit:{userId}:weekly:{YYYY-WW}
 *
 * All values are computed in exact BigInt base units (1 XLM = 10_000_000 stroops)
 * to eliminate IEEE-754 floating-point drift.
 */

import { getRedis } from "../lib/redis";
import { createChildLogger } from "../lib/logger";
import {
  STELLAR_DECIMALS,
  formatDisplayUnits,
  fromBaseUnits,
  parseToBaseUnits,
} from "../lib/money";

const log = createChildLogger("limitGuard");

export type AmountInput = bigint | string | number;

const MAX_REDIS_SAFE_INT = BigInt(Number.MAX_SAFE_INTEGER);

export interface LimitCheckResult {
  allowed: boolean;
  reason?: string;
  reserved?: boolean;
}

function todayKey(userId: string): string {
  const d = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return `limit:${userId}:daily:${d}`;
}

function weekKey(userId: string): string {
  const now = new Date();
  // ISO week number
  const startOfYear = new Date(now.getFullYear(), 0, 1);
  const week = Math.ceil(
    ((now.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getDay() + 1) / 7,
  );
  return `limit:${userId}:weekly:${now.getFullYear()}-W${String(week).padStart(2, "0")}`;
}

function parsePositiveBaseUnits(amount: AmountInput): bigint {
  try {
    const baseUnits = parseToBaseUnits(amount, STELLAR_DECIMALS);
    return baseUnits > 0n ? baseUnits : 0n;
  } catch {
    return 0n;
  }
}

function parseOptionalLimitBaseUnits(limit: AmountInput | null | undefined): bigint | null {
  if (limit === null || limit === undefined) return null;
  const baseUnits = parseToBaseUnits(limit, STELLAR_DECIMALS);
  return baseUnits >= 0n ? baseUnits : 0n;
}

function toRedisInt(baseUnits: bigint): number {
  if (baseUnits > MAX_REDIS_SAFE_INT || baseUnits < -MAX_REDIS_SAFE_INT) {
    throw new RangeError(
      `Base-unit counter ${baseUnits.toString()} exceeds Redis safe integer range`,
    );
  }
  return Number(baseUnits);
}

function parseRedisCounter(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid Redis counter value: ${value}`);
    }
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`Invalid Redis counter string: "${value}"`);
    }
    return BigInt(trimmed);
  }
  throw new Error(`Unexpected Redis counter type: ${typeof value}`);
}

/**
 * Check whether executing `amount` (in BigInt stroops or decimal XLM) is allowed
 * under the user's configured limits.
 *
 * Remediation for Security & TOCTOU:
 * 1. Fail Closed: If dailyLimit or weeklyLimit is set and Redis is unreachable or throws,
 *    we block the transaction instead of failing open, preventing unconstrained spend.
 * 2. Atomic Reservation: Uses atomic INCRBY on daily/weekly counters BEFORE execution.
 *    If the limit is exceeded, immediately rolls back (DECRBY) and returns allowed: false.
 *    This prevents concurrent transactions from bypassing limits via TOCTOU race conditions.
 * 3. Execution Rollback: If on-chain transaction execution fails, caller can invoke `rollbackSpend()`.
 */
export async function checkSpendingLimit(
  userId: string,
  amount: AmountInput,
  dailyLimit: AmountInput | null,
  weeklyLimit: AmountInput | null,
): Promise<LimitCheckResult> {
  const stroopAmount = parsePositiveBaseUnits(amount);
  if (!userId || stroopAmount <= 0n) {
    return { allowed: true, reserved: false };
  }

  let dailyStroopLimit: bigint | null;
  let weeklyStroopLimit: bigint | null;
  try {
    dailyStroopLimit = parseOptionalLimitBaseUnits(dailyLimit);
    weeklyStroopLimit = parseOptionalLimitBaseUnits(weeklyLimit);
  } catch (err: any) {
    return {
      allowed: false,
      reason: `Invalid spending limit configuration: ${err?.message ?? "Parse error"}`,
      reserved: false,
    };
  }

  const hasLimits = dailyStroopLimit !== null || weeklyStroopLimit !== null;
  const redis = getRedis();

  // Fail-closed security rule:
  // If user has configured limits, but Redis is unreachable, reject the transaction
  // to prevent unmonitored overspending during outages.
  if (!redis) {
    if (hasLimits) {
      return {
        allowed: false,
        reason: "Spending limit verification service is unreachable (failing closed for security)",
        reserved: false,
      };
    }
    // No limits configured — safe to proceed without Redis
    return { allowed: true, reserved: false };
  }

  const dk = todayKey(userId);
  const wk = weekKey(userId);

  try {
    const redisDelta = toRedisInt(stroopAmount);

    // Atomically increment cumulative counters (INCRBY) up front to avoid TOCTOU races
    const [rawDaily, rawWeekly] = await Promise.all([
      redis.incrby(dk, redisDelta),
      redis.incrby(wk, redisDelta),
    ]);

    const newDaily = parseRedisCounter(rawDaily);
    const newWeekly = parseRedisCounter(rawWeekly);

    // Ensure TTL is set on tracking keys (25 hours for daily, 8 days for weekly)
    await Promise.all([
      redis.expire(dk, 60 * 60 * 25),
      redis.expire(wk, 60 * 60 * 24 * 8),
    ]);

    // Evaluate daily limit
    if (dailyStroopLimit !== null && newDaily > dailyStroopLimit) {
      await rollbackSpend(userId, stroopAmount);
      const spentToday = newDaily > stroopAmount ? newDaily - stroopAmount : 0n;
      return {
        allowed: false,
        reason:
          `Daily limit of ${formatDisplayUnits(dailyStroopLimit, STELLAR_DECIMALS)} XLM reached ` +
          `(spent ${formatDisplayUnits(spentToday, STELLAR_DECIMALS)} XLM today, ` +
          `attempted ${formatDisplayUnits(stroopAmount, STELLAR_DECIMALS)} XLM)`,
        reserved: false,
      };
    }

    // Evaluate weekly limit
    if (weeklyStroopLimit !== null && newWeekly > weeklyStroopLimit) {
      await rollbackSpend(userId, stroopAmount);
      const spentThisWeek = newWeekly > stroopAmount ? newWeekly - stroopAmount : 0n;
      return {
        allowed: false,
        reason:
          `Weekly limit of ${formatDisplayUnits(weeklyStroopLimit, STELLAR_DECIMALS)} XLM reached ` +
          `(spent ${formatDisplayUnits(spentThisWeek, STELLAR_DECIMALS)} XLM this week, ` +
          `attempted ${formatDisplayUnits(stroopAmount, STELLAR_DECIMALS)} XLM)`,
        reserved: false,
      };
    }

    // Within limits and atomically reserved
    return { allowed: true, reserved: true };
  } catch (err: any) {
    log.error({ userId, err: err?.message }, "Redis error during spending limit check");
    if (hasLimits) {
      // Fail-closed on Redis operation error when user has spending limits configured
      return {
        allowed: false,
        reason: `Spending limit verification error: ${err?.message ?? "Service error"} (failing closed for security)`,
        reserved: false,
      };
    }
    return { allowed: true, reserved: false };
  }
}

/**
 * Rollback a reserved spend. Call if transaction execution fails on-chain.
 */
export async function rollbackSpend(userId: string, amount: AmountInput): Promise<void> {
  const stroopAmount = parsePositiveBaseUnits(amount);
  if (!userId || stroopAmount <= 0n) return;

  const redis = getRedis();
  if (!redis) return;

  const dk = todayKey(userId);
  const wk = weekKey(userId);

  try {
    const redisDelta = toRedisInt(stroopAmount);
    const decr = (key: string, val: number) =>
      typeof redis.decrby === "function" ? redis.decrby(key, val) : redis.incrby(key, -val);

    await Promise.all([
      decr(dk, redisDelta),
      decr(wk, redisDelta),
    ]);
  } catch (err: any) {
    log.error({ userId, err: err?.message }, "Failed to rollback spend");
  }
}

/**
 * Record a completed spend directly.
 * Kept for backward compatibility or when a spend was not pre-reserved via checkSpendingLimit.
 */
export async function recordSpend(userId: string, amount: AmountInput): Promise<void> {
  const stroopAmount = parsePositiveBaseUnits(amount);
  if (!userId || stroopAmount <= 0n) return;

  const redis = getRedis();
  if (!redis) return;

  const [dk, wk] = [todayKey(userId), weekKey(userId)];

  try {
    const redisDelta = toRedisInt(stroopAmount);
    await Promise.all([
      redis
        .pipeline()
        .incrby(dk, redisDelta)
        .expire(dk, 60 * 60 * 25)
        .exec(),
      redis
        .pipeline()
        .incrby(wk, redisDelta)
        .expire(wk, 60 * 60 * 24 * 8)
        .exec(),
    ]);
  } catch (err: any) {
    log.error({ userId, err: err?.message }, "Failed to record spend");
  }
}

/**
 * Get current cumulative spend for today and this week in exact BigInt stroops.
 */
export async function getCurrentSpendBaseUnits(
  userId: string,
): Promise<{ dailySpendStroops: bigint; weeklySpendStroops: bigint }> {
  const redis = getRedis();
  if (!redis || !userId) {
    return { dailySpendStroops: 0n, weeklySpendStroops: 0n };
  }

  try {
    const [rawDaily, rawWeekly] = await Promise.all([
      redis.get<number | string>(todayKey(userId)),
      redis.get<number | string>(weekKey(userId)),
    ]);

    const parseStored = (v: unknown): bigint => {
      if (v === null || v === undefined) return 0n;
      const parsed = parseRedisCounter(v);
      return parsed > 0n ? parsed : 0n;
    };

    return {
      dailySpendStroops: parseStored(rawDaily),
      weeklySpendStroops: parseStored(rawWeekly),
    };
  } catch {
    return { dailySpendStroops: 0n, weeklySpendStroops: 0n };
  }
}

/**
 * Get current cumulative spend for today and this week in XLM.
 */
export async function getCurrentSpend(
  userId: string,
): Promise<{ dailySpendXLM: number; weeklySpendXLM: number }> {
  const { dailySpendStroops, weeklySpendStroops } = await getCurrentSpendBaseUnits(userId);
  return {
    dailySpendXLM: Number(fromBaseUnits(dailySpendStroops, STELLAR_DECIMALS)),
    weeklySpendXLM: Number(fromBaseUnits(weeklySpendStroops, STELLAR_DECIMALS)),
  };
}
