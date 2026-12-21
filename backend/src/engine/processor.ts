import { errorMessage } from "../lib/errors";
/**
 * BullMQ Payment Event Processor
 *
 * Steps for every payment job:
 *  1. Query active rules for this user
 *  2. Match rules against the payment trigger
 *  3. Calculate execution amount (flat or percentage)
 *  4. Check daily/weekly spending limit via Redis
 *  5. Build + sign + submit the Stellar transaction
 *  6. Record the transaction in the DB
 *  7. Update Redis spend counters
 *
 * processPaymentDirect() is also exported for direct invocation
 * from the Horizon stream — so rules fire even when BullMQ/Redis is down.
 */

import { Worker, Job } from "bullmq";
import { getDb } from "../lib/db";
import { claimPayment, executeRuleTransaction } from "../lib/engine";
import { doesPaymentMatchTrigger } from "../lib/paymentTrigger";
import { readConfiguredLimit } from "../lib/pagination";
import { createChildLogger } from "../lib/logger";
import { recordRuleExecution } from "../lib/metrics";
import {
  STELLAR_DECIMALS,
  formatDisplayUnits,
  fromBaseUnits,
  parseToBaseUnits,
  percentageOf,
  toBaseUnits,
} from "../lib/money";
import { checkSpendingLimit, recordSpend, rollbackSpend } from "./limitGuard";
import { PAYMENT_QUEUE_NAME, type PaymentJobData, type CronJobData, CRON_QUEUE_NAME, getConnectionOptions } from "./queue";

const log = createChildLogger("processor");

export type SupportedAsset = "XLM" | "USDC";

export const DEFAULT_MAX_RULES_PER_USER = 20;

/**
 * Parse an asset identifier string (e.g. "XLM", "USDC:G...") into supported asset code.
 */
export function parseAssetCode(asset: string): SupportedAsset | null {
  const code = asset === "XLM" ? "XLM" : asset.split(":")[0]?.toUpperCase();
  return code === "XLM" || code === "USDC" ? code : null;
}

export interface RuleExecutionResult {
  ruleId: string;
  status: "executed" | "failed" | "blocked" | "skipped";
  txHash?: string;
  amount?: string;
  asset?: SupportedAsset | null;
  destination?: string | null;
  reason?: string;
  error?: string;
}

export interface ProcessPaymentResult {
  skipped?: boolean;
  reason?: string;
  processed?: number;
  results?: RuleExecutionResult[];
}

export interface ProcessCronResult {
  status: "executed" | "blocked" | "skipped" | "failed";
  txHash?: string;
  amount?: string;
  reason?: string;
  skipped?: boolean;
  destination?: string | null;
  error?: string;
}

/**
 * Core payment processing logic — exported for direct use.
 * Called by both the BullMQ worker AND directly from the Horizon stream.
 */
export async function processPaymentDirect(data: PaymentJobData): Promise<ProcessPaymentResult> {
  const { userId, publicKey, paymentHorizonId, amount, asset } = data;
  const sql = getDb();
  const maxRules = readConfiguredLimit("MAX_RULES_PER_USER", DEFAULT_MAX_RULES_PER_USER);
  const paymentLog = log.child({ userId, paymentHorizonId, asset });

  paymentLog.info({ amount, publicKeyPrefix: publicKey.slice(0, 8) }, "Processing incoming payment");

  // ── Step 1: Fetch user + active rules
  const [userRows, rules] = await Promise.all([
    sql`SELECT id, "dailyLimit", "weeklyLimit" FROM "User" WHERE id = ${userId}::uuid LIMIT 1`,
    sql`
      SELECT * FROM "Rule"
      WHERE "userId" = ${userId}::uuid AND status = 'active'
      ORDER BY "createdAt" ASC
      LIMIT ${maxRules}
    `,
  ]);

  if (userRows.length === 0) {
    paymentLog.warn("User not found");
    return { skipped: true, reason: "user_not_found" };
  }

  paymentLog.info({ activeRuleCount: rules.length }, "Loaded active rules for user");
  if (rules.length === 0) return { skipped: true, reason: "no_rules" };

  const user = userRows[0];
  const dailyLimitStroops =
    user.dailyLimit !== null && user.dailyLimit !== undefined && String(user.dailyLimit).trim() !== ""
      ? parseToBaseUnits(String(user.dailyLimit), STELLAR_DECIMALS)
      : null;
  const weeklyLimitStroops =
    user.weeklyLimit !== null && user.weeklyLimit !== undefined && String(user.weeklyLimit).trim() !== ""
      ? parseToBaseUnits(String(user.weeklyLimit), STELLAR_DECIMALS)
      : null;
  let paymentStroops: bigint;
  try {
    paymentStroops = toBaseUnits(String(amount), STELLAR_DECIMALS);
  } catch {
    return { skipped: true, reason: "invalid_payment_amount" };
  }
  if (paymentStroops <= 0n) {
    return { skipped: true, reason: "non_positive_payment_amount" };
  }
  // Rules execute in the same asset that was received.
  const assetCode = parseAssetCode(asset);

  // ── Step 3: Fetch vaults
  const vaults = await sql`
    SELECT type, "publicKey" FROM "Vault"
    WHERE "userId" = ${userId}::uuid
  `;
  const savingsVault = vaults.find((v: any) => v.type === "savings");
  const investVault  = vaults.find((v: any) => v.type === "investment");

  const results: RuleExecutionResult[] = [];
  let paymentClaimed = false;

  // ── Step 4: Match + execute each rule
  for (const rule of rules) {
    const ruleLog = paymentLog.child({ ruleId: rule.id });
    const triggerMatches = doesPaymentMatchTrigger(rule.trigger as string, asset);
    ruleLog.debug({ trigger: rule.trigger, triggerMatches }, "Evaluated rule trigger");
    if (!triggerMatches) continue;

    const ruleAmountRaw = String(rule.amount);
    let execStroops: bigint;
    try {
      execStroops = rule.isPercentage
        ? percentageOf(paymentStroops, ruleAmountRaw)
        : toBaseUnits(ruleAmountRaw, STELLAR_DECIMALS);
    } catch (amountErr) {
      console.warn(`[Processor] ⚠ Invalid rule amount "${ruleAmountRaw}" for rule ${rule.id}:`, errorMessage(amountErr));
      continue;
    }

    if (execStroops <= 0n) {
      ruleLog.info("Amount too small — skipping");
      recordRuleExecution("skipped", assetCode);
      continue;
    }

    const execAmountStr = fromBaseUnits(execStroops, STELLAR_DECIMALS);

    ruleLog.info(
      { execAmount: execAmountStr, assetCode, isPercentage: rule.isPercentage, ruleAmount: rule.amount, paymentAmount: amount },
      "Calculated rule execution amount",
    );

    if (execStroops > paymentStroops) {
      ruleLog.info({ execAmount: execAmountStr, paymentAmount: amount }, "Rule amount exceeds payment — skipping");
      recordRuleExecution("skipped", assetCode);
      continue;
    }

    // ── Determine destination vault
    const action = (rule.action as string).toLowerCase();
    let destination: string | null = null;

    if (action.includes("save") || action.includes("saving")) {
      destination = savingsVault?.publicKey ?? null;
    } else if (action.includes("invest") || action.includes("investment")) {
      destination = investVault?.publicKey ?? null;
    }

    if (!destination) {
      ruleLog.warn({ action }, "No vault found — user must create one in the Vault tab");
      recordRuleExecution("failed", assetCode);
      results.push({ ruleId: rule.id, status: "failed", error: "No vault found — create one in the Vault tab" });
      continue;
    }

    if (!paymentClaimed) {
      // The unique paymentId constraint makes this claim atomic across workers.
      paymentClaimed = await claimPayment(paymentHorizonId, userId, sql);
      if (!paymentClaimed) {
        ruleLog.info("Payment already claimed by another worker — skipping");
        return { skipped: true, reason: "duplicate" };
      }
    }

    // ── Spending limit check (fail-closed, atomic reservation prevents TOCTOU race conditions)
    let limitReserved = false;
    try {
      const limitCheck = await checkSpendingLimit(userId, execStroops, dailyLimitStroops, weeklyLimitStroops);
      if (!limitCheck.allowed) {
        ruleLog.info({ reason: limitCheck.reason }, "Rule blocked by spending limit");
        recordRuleExecution("blocked", assetCode);
        results.push({ ruleId: rule.id, status: "blocked", reason: limitCheck.reason });
        continue;
      }
      limitReserved = limitCheck.reserved ?? false;
    } catch (limitErr) {
      ruleLog.error({ err: errorMessage(limitErr) }, "Spending limit check error (failing closed)");
      recordRuleExecution("blocked", assetCode);
      results.push({ ruleId: rule.id, status: "blocked", reason: `Spending limit verification failed: ${errorMessage(limitErr)}` });
      continue;
    }

    const memo = (rule.memo as string | null) ?? `AutoPilot:${action}`.slice(0, 28);
    ruleLog.info({ execAmountStr, assetCode, action, destinationPrefix: destination.slice(0, 8) }, "Submitting rule transaction");

    try {
      // assetCode is non-null here — doesPaymentMatchTrigger() rejects unsupported assets.
      const txHash = await executeRuleTransaction(destination, execAmountStr, memo, assetCode!);

      try {
        await sql`
          INSERT INTO "AutomatedTransaction"
            (id, "userId", "ruleId", amount, type, asset, memo, "txHash", "createdAt")
          VALUES
            (gen_random_uuid(), ${userId}::uuid, ${rule.id}::uuid,
             ${execAmountStr}::numeric, ${action}, ${assetCode}, ${memo}, ${txHash}, NOW())
        `;
      } catch (insertErr) {
        if (isDuplicateTransaction(insertErr)) {
          ruleLog.info({ txHash }, "Duplicate txHash detected — skipping");
          recordRuleExecution("skipped", assetCode);
          continue;
        }
        throw insertErr;
      }

      // ── Step 8: Increment linked Goal's currentAmount ──────────────
      // Only credit goals denominated in the asset that just moved: adding
      // 5 USDC to a 1000 XLM goal would silently corrupt its progress.
      try {
        await sql`
          UPDATE "Goal"
          SET
            "currentAmount" = "currentAmount" + ${execAmountStr}::numeric,
            "updatedAt" = NOW()
          WHERE "linkedRuleId" = ${rule.id}::uuid
            AND "userId" = ${userId}::uuid
            AND asset = ${assetCode}
            AND "currentAmount" < "targetAmount"
        `;
      } catch (goalErr) {
        ruleLog.warn({ err: errorMessage(goalErr) }, "Could not update goal for rule");
      }

      // If spend was not pre-reserved via checkSpendingLimit, record now
      if (!limitReserved) {
        try { await recordSpend(userId, execStroops); } catch {}
      }

      ruleLog.info({ action, execAmountStr, assetCode, txHash }, "Rule executed");
      recordRuleExecution("executed", assetCode);
      results.push({ ruleId: rule.id, status: "executed", txHash, amount: execAmountStr, asset: assetCode, destination });

    } catch (txErr) {
      // Transaction failed — roll back reserved spend in Redis
      if (limitReserved) {
        await rollbackSpend(userId, execStroops).catch((rbErr) =>
          ruleLog.error({ err: errorMessage(rbErr) }, "Failed to rollback spend for rule")
        );
      }
      ruleLog.error({ err: errorMessage(txErr) }, "Rule transaction failed");
      recordRuleExecution("failed", assetCode);
      results.push({ ruleId: rule.id, status: "failed", error: errorMessage(txErr) });
    }
  }

  return { processed: results.length, results };
}

// ── BullMQ worker wrapper ─────────────────────────────────────────────────

async function processPaymentJob(job: Job<PaymentJobData>): Promise<ProcessPaymentResult> {
  return processPaymentDirect(job.data);
}

export async function processCronJob(job: Job<CronJobData>): Promise<ProcessCronResult> {
  const { userId, ruleId, amount, action, memo, isPercentage } = job.data;
  const sql = getDb();
  const cronLog = log.child({ jobId: job.id, userId, ruleId });

  cronLog.info({ isPercentage }, "Processing cron rule job");

  const cronAsset: SupportedAsset = job.data.asset === "USDC" ? "USDC" : "XLM";

  let execStroops: bigint;
  try {
    execStroops = parseToBaseUnits(amount, STELLAR_DECIMALS);
  } catch {
    recordRuleExecution("skipped", cronAsset);
    return { status: "skipped", skipped: true, reason: "invalid_amount" };
  }
  if (execStroops <= 0n) {
    recordRuleExecution("skipped", cronAsset);
    return { status: "skipped", skipped: true, reason: "zero_amount" };
  }

  const [userRows, vaults] = await Promise.all([
    sql`
      SELECT id, "dailyLimit", "weeklyLimit" FROM "User" WHERE id = ${userId}::uuid LIMIT 1
    `,
    sql`
      SELECT type, "publicKey" FROM "Vault"
      WHERE "userId" = ${userId}::uuid
    `,
  ]);
  if (userRows.length === 0) {
    recordRuleExecution("skipped", cronAsset);
    return { status: "skipped", skipped: true, reason: "user_not_found" };
  }

  const savingsVault = vaults.find((v: any) => v.type === "savings");
  const investVault  = vaults.find((v: any) => v.type === "investment");

  const actionLower = (action ?? "").toLowerCase();
  let destination: string | null = null;

  if (actionLower.includes("save") || actionLower.includes("saving")) {
    destination = savingsVault?.publicKey ?? null;
  } else if (actionLower.includes("invest") || actionLower.includes("investment")) {
    destination = investVault?.publicKey ?? null;
  }

  if (!destination) {
    cronLog.warn({ action }, "No vault found for cron rule");
    recordRuleExecution("failed", cronAsset);
    return { status: "failed", error: "No vault found — create one in the Vault tab" };
  }

  const user = userRows[0];
  const dailyLimitStroops =
    user.dailyLimit !== null && user.dailyLimit !== undefined && String(user.dailyLimit).trim() !== ""
      ? parseToBaseUnits(String(user.dailyLimit), STELLAR_DECIMALS)
      : null;
  const weeklyLimitStroops =
    user.weeklyLimit !== null && user.weeklyLimit !== undefined && String(user.weeklyLimit).trim() !== ""
      ? parseToBaseUnits(String(user.weeklyLimit), STELLAR_DECIMALS)
      : null;

  let limitReserved = false;
  try {
    const limitCheck = await checkSpendingLimit(
      userId,
      execStroops,
      dailyLimitStroops,
      weeklyLimitStroops,
    );

    if (!limitCheck.allowed) {
      cronLog.info({ reason: limitCheck.reason }, "Cron rule blocked by spending limit");
      recordRuleExecution("blocked", cronAsset);
      return { status: "blocked", reason: limitCheck.reason };
    }
    limitReserved = limitCheck.reserved ?? false;
  } catch (limitErr) {
    cronLog.error({ err: errorMessage(limitErr) }, "Cron rule blocked due to limit verification error (failing closed)");
    recordRuleExecution("blocked", cronAsset);
    return { status: "blocked", reason: `Spending limit verification error: ${errorMessage(limitErr)}` };
  }

  const execAmountStr = fromBaseUnits(execStroops, STELLAR_DECIMALS);
  const memoText = (memo ?? `AutoPilot:${action}:${formatDisplayUnits(execStroops, STELLAR_DECIMALS)}`).slice(0, 28);

  try {
    const txHash = await executeRuleTransaction(destination, execAmountStr, memoText, cronAsset);
    try {
      await sql`
        INSERT INTO "AutomatedTransaction"
          (id, "userId", "ruleId", amount, type, asset, memo, "txHash", "createdAt")
        VALUES
          (gen_random_uuid(), ${userId}::uuid, ${ruleId}::uuid,
           ${execAmountStr}::numeric, ${action.toLowerCase()}, ${cronAsset}, ${memoText}, ${txHash}, NOW())
      `;
    } catch (insertErr) {
      if (isDuplicateTransaction(insertErr)) {
        cronLog.info({ txHash }, "Duplicate cron txHash detected — skipping");
        recordRuleExecution("skipped", cronAsset);
        return { status: "skipped", reason: "duplicate_txHash" };
      }
      throw insertErr;
    }

    // Step: Increment linked Goal's currentAmount (if any)
    try {
      await sql`
        UPDATE "Goal"
        SET
          "currentAmount" = "currentAmount" + ${execAmountStr}::numeric,
          "updatedAt" = NOW()
        WHERE "linkedRuleId" = ${ruleId}::uuid
          AND "userId" = ${userId}::uuid
          AND asset = ${cronAsset}
          AND "currentAmount" < "targetAmount"
      `;
    } catch (goalErr) {
      cronLog.warn({ err: errorMessage(goalErr) }, "Could not update goal for cron rule");
    }

    if (!limitReserved) {
      try { await recordSpend(userId, execStroops); } catch {}
    }
    cronLog.info({ action, execAmountStr, cronAsset, txHash }, "Cron rule executed");
    recordRuleExecution("executed", cronAsset);
    return { status: "executed", txHash, amount: execAmountStr, destination };
  } catch (err) {
    if (limitReserved) {
      await rollbackSpend(userId, execStroops).catch((rbErr) =>
        cronLog.error({ err: errorMessage(rbErr) }, "Failed to rollback spend for cron rule")
      );
    }
    cronLog.error({ err: errorMessage(err) }, "Cron transaction failed");
    recordRuleExecution("failed", cronAsset);
    throw err;
  }
}


// ── Start workers ─────────────────────────────────────────────────────────

export function startWorkers() {
  const connection = getConnectionOptions();

  const paymentWorker = new Worker<PaymentJobData>(PAYMENT_QUEUE_NAME, processPaymentJob, {
    connection,
    concurrency: 5,
  });

  const cronWorker = new Worker<CronJobData>(CRON_QUEUE_NAME, processCronJob, {
    connection,
    concurrency: 2,
  });

  paymentWorker.on("completed", (job, result) => {
    log.info({ jobId: job.id, result }, "Payment worker job completed");
  });

  paymentWorker.on("failed", (job, err) => {
    log.error({ jobId: job?.id, err: err.message }, "Payment worker job failed");
  });

  cronWorker.on("failed", (job, err) => {
    log.error({ jobId: job?.id, err: err.message }, "Cron worker job failed");
  });

  log.info("BullMQ workers started (payment + cron)");

  return { paymentWorker, cronWorker };
}

function isDuplicateTransaction(error: unknown): boolean {
  return (typeof error === "object" && error !== null && "code" in error && error.code === "23505")
    || errorMessage(error).includes("AutomatedTransaction_txHash_key");
}
