/**
 * Spending Limit Guard
 *
 * Uses Redis INCRBY + EXPIRE to track cumulative spend per user
 * within a rolling daily / weekly window.
 *
 * Key pattern: limit:{userId}:daily:{YYYY-MM-DD}
 *              limit:{userId}:weekly:{YYYY-WW}
 *
 * All limit math is performed purely in BigInt base units (default: Stellar
 * stroops, 10^7 per XLM/USDC) to avoid IEEE-754 floating-point drift.
 */

import { getRedis } from "../lib/redis";
import {
  STELLAR_DECIMALS,
  DecimalInput,
  coerceToBaseUnits,
  fromBaseUnits,
  parseOptionalBaseUnits,
} from "../lib/money";

const MAX_REDIS_SAFE_INT = BigInt(Number.MAX_SAFE_INTEGER);

export type SpendAmountInput = DecimalInput | bigint;

export interface LimitCheckResult {
  allowed: boolean;
  reason?: string;
  reserved?: boolean;
}

export interface CurrentSpendResult {
  dailySpendXLM: number;
  weeklySpendXLM: number;
  dailySpendBaseUnits: bigint;
  weeklySpendBaseUnits: bigint;
  dailySpendFormatted: string;
  weeklySpendFormatted: string;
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
    ((now.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getDay() + 1) / 7
  );
  return `limit:${userId}:weekly:${now.getFullYear()}-W${String(week).padStart(2, "0")}`;
}

function toSafeRedisDelta(baseUnits: bigint): number {
  const abs = baseUnits < 0n ? -baseUnits : baseUnits;
  if (abs > MAX_REDIS_SAFE_INT) {
    throw new RangeError(
      `Base-unit value ${baseUnits.toString()} exceeds Redis INCRBY safe integer range`
    );
  }
  return Number(baseUnits);
}

function parseRedisBigInt(raw: unknown): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) {
      throw new RangeError(`Unsafe integer counter returned by Redis: ${raw}`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return 0n;
}

function tryCoerceSpend(value: SpendAmountInput, decimals: number): bigint | null {
  try {
    return coerceToBaseUnits(value, decimals);
  } catch {
    return null;
  }
}

function hasLimitInput(value: SpendAmountInput | null | undefined): boolean {
  return (
    value !== null &&
    value !== undefined &&
    (typeof value !== "string" || value.trim() !== "")
  );
}

/**
 * Check whether executing `amount` is allowed under the user's limits.
 *
 * Accepts either human-readable decimal strings/numbers (converted deterministically
 * via `toBaseUnits`) or pre-scaled `bigint` base units.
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
  amount: SpendAmountInput,
  dailyLimit: SpendAmountInput | null,
  weeklyLimit: SpendAmountInput | null,
  decimals: number = STELLAR_DECIMALS
): Promise<LimitCheckResult> {
  if (!userId) {
    return { allowed: true, reserved: false };
  }

  const amountBase = tryCoerceSpend(amount, decimals);
  if (amountBase === null || amountBase <= 0n) {
    return { allowed: true, reserved: false };
  }

  const hasLimits = hasLimitInput(dailyLimit) || hasLimitInput(weeklyLimit);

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

  let redisDelta: number | null = null;
  let dailyIncremented = false;
  let weeklyIncremented = false;

  try {
    const dailyLimitBase = parseOptionalBaseUnits(dailyLimit, decimals);
    const weeklyLimitBase = parseOptionalBaseUnits(weeklyLimit, decimals);

    redisDelta = toSafeRedisDelta(amountBase);

    // Atomically increment cumulative counters (INCRBY) up front to avoid TOCTOU races.
    // Track each key independently so any downstream failure rolls back only incremented keys.
    const [dailySettlement, weeklySettlement] = await Promise.allSettled([
      redis.incrby(dk, redisDelta),
      redis.incrby(wk, redisDelta),
    ]);

    if (dailySettlement.status === "fulfilled") {
      dailyIncremented = true;
    }
    if (weeklySettlement.status === "fulfilled") {
      weeklyIncremented = true;
    }
    if (dailySettlement.status === "rejected") {
      throw dailySettlement.reason;
    }
    if (weeklySettlement.status === "rejected") {
      throw weeklySettlement.reason;
    }

    const newDaily = parseRedisBigInt(dailySettlement.value);
    const newWeekly = parseRedisBigInt(weeklySettlement.value);

    // Ensure TTL is set on tracking keys (25 hours for daily, 8 days for weekly)
    await Promise.all([
      redis.expire(dk, 60 * 60 * 25),
      redis.expire(wk, 60 * 60 * 24 * 8),
    ]);

    // Evaluate daily limit purely in BigInt base units
    if (dailyLimitBase !== null && newDaily > dailyLimitBase) {
      await rollbackSpend(userId, amountBase, decimals);
      const spentTodayBase = newDaily > amountBase ? newDaily - amountBase : 0n;
      const limitLabel = fromBaseUnits(dailyLimitBase, decimals, { trimTrailingZeros: true });
      const spentLabel = fromBaseUnits(spentTodayBase, decimals, { trimTrailingZeros: true });
      const attemptLabel = fromBaseUnits(amountBase, decimals, { trimTrailingZeros: true });
      return {
        allowed: false,
        reason: `Daily limit of ${limitLabel} XLM reached (spent ${spentLabel} XLM today, attempted ${attemptLabel} XLM)`,
        reserved: false,
      };
    }

    // Evaluate weekly limit purely in BigInt base units
    if (weeklyLimitBase !== null && newWeekly > weeklyLimitBase) {
      await rollbackSpend(userId, amountBase, decimals);
      const spentThisWeekBase = newWeekly > amountBase ? newWeekly - amountBase : 0n;
      const limitLabel = fromBaseUnits(weeklyLimitBase, decimals, { trimTrailingZeros: true });
      const spentLabel = fromBaseUnits(spentThisWeekBase, decimals, { trimTrailingZeros: true });
      const attemptLabel = fromBaseUnits(amountBase, decimals, { trimTrailingZeros: true });
      return {
        allowed: false,
        reason: `Weekly limit of ${limitLabel} XLM reached (spent ${spentLabel} XLM this week, attempted ${attemptLabel} XLM)`,
        reserved: false,
      };
    }

    // Within limits and atomically reserved
    return { allowed: true, reserved: true };
  } catch (err: any) {
    console.error("[LimitGuard] Redis error during spending limit check:", err?.message);

    if ((dailyIncremented || weeklyIncremented) && redisDelta !== null) {
      try {
        const decr = (key: string, val: number) =>
          typeof (redis as any).decrby === "function"
            ? (redis as any).decrby(key, val)
            : redis.incrby(key, -val);
        const rollbacks: Promise<unknown>[] = [];
        if (dailyIncremented) rollbacks.push(decr(dk, redisDelta));
        if (weeklyIncremented) rollbacks.push(decr(wk, redisDelta));

        const rollbackResults = await Promise.allSettled(rollbacks);
        for (const res of rollbackResults) {
          if (res.status === "rejected") {
            console.error(
              `[LimitGuard] Failed to rollback spend after error for user ${userId}:`,
              res.reason?.message ?? res.reason
            );
          }
        }
      } catch (rollbackErr: any) {
        console.error(
          `[LimitGuard] Failed to rollback spend after error for user ${userId}:`,
          rollbackErr?.message
        );
      }
    }

    if (hasLimits) {
      // Fail-closed on verification/Redis error when user has spending limits configured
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
export async function rollbackSpend(
  userId: string,
  amount: SpendAmountInput,
  decimals: number = STELLAR_DECIMALS
): Promise<void> {
  if (!userId) return;

  const amountBase = tryCoerceSpend(amount, decimals);
  if (amountBase === null || amountBase <= 0n) return;

  const redis = getRedis();
  if (!redis) return;

  const dk = todayKey(userId);
  const wk = weekKey(userId);

  try {
    const redisDelta = toSafeRedisDelta(amountBase);
    const decr = (key: string, val: number) =>
      typeof (redis as any).decrby === "function"
        ? (redis as any).decrby(key, val)
        : redis.incrby(key, -val);

    await Promise.all([decr(dk, redisDelta), decr(wk, redisDelta)]);
  } catch (err: any) {
    console.error(`[LimitGuard] Failed to rollback spend for user ${userId}:`, err?.message);
  }
}

/**
 * Record a completed spend directly.
 * Kept for backward compatibility or when a spend was not pre-reserved via checkSpendingLimit.
 */
export async function recordSpend(
  userId: string,
  amount: SpendAmountInput,
  decimals: number = STELLAR_DECIMALS
): Promise<void> {
  if (!userId) return;

  const amountBase = tryCoerceSpend(amount, decimals);
  if (amountBase === null || amountBase <= 0n) return;

  const redis = getRedis();
  if (!redis) return;

  const [dk, wk] = [todayKey(userId), weekKey(userId)];

  try {
    const redisDelta = toSafeRedisDelta(amountBase);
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
    console.error(`[LimitGuard] Failed to record spend for user ${userId}:`, err?.message);
  }
}

/**
 * Get current cumulative spend for today and this week in exact base units and formatted decimals.
 */
export async function getCurrentSpend(
  userId: string,
  decimals: number = STELLAR_DECIMALS
): Promise<CurrentSpendResult> {
  const zeroFormatted = fromBaseUnits(0n, decimals);
  const empty: CurrentSpendResult = {
    dailySpendXLM: 0,
    weeklySpendXLM: 0,
    dailySpendBaseUnits: 0n,
    weeklySpendBaseUnits: 0n,
    dailySpendFormatted: zeroFormatted,
    weeklySpendFormatted: zeroFormatted,
  };

  const redis = getRedis();
  if (!redis || !userId) {
    return empty;
  }

  try {
    const [rawDaily, rawWeekly] = await Promise.all([
      redis.get<number | string>(todayKey(userId)),
      redis.get<number | string>(weekKey(userId)),
    ]);

    const dailyRaw = parseRedisBigInt(rawDaily);
    const weeklyRaw = parseRedisBigInt(rawWeekly);
    const dailySpendBaseUnits = dailyRaw > 0n ? dailyRaw : 0n;
    const weeklySpendBaseUnits = weeklyRaw > 0n ? weeklyRaw : 0n;

    const dailySpendFormatted = fromBaseUnits(dailySpendBaseUnits, decimals);
    const weeklySpendFormatted = fromBaseUnits(weeklySpendBaseUnits, decimals);

    return {
      dailySpendXLM: Number(dailySpendFormatted),
      weeklySpendXLM: Number(weeklySpendFormatted),
      dailySpendBaseUnits,
      weeklySpendBaseUnits,
      dailySpendFormatted,
      weeklySpendFormatted,
    };
  } catch {
    return empty;
  }
}
