import "dotenv/config";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getDb } from "../lib/db";
import { claimPayment } from "../lib/engine";
import { checkSpendingLimit, rollbackSpend } from "../engine/limitGuard";
import { getPaymentQueue, type PaymentJobData } from "../engine/queue";
import type { SeededLoadUser } from "./seed-load-test";

interface SeedFile {
  users: SeededLoadUser[];
}

async function runBurst() {
  const burstSize = Math.max(10, Number(process.env.LOAD_BURST_SIZE ?? 200) || 200);
  const here = dirname(fileURLToPath(import.meta.url));
  const seedPath = resolve(here, "../../../tests/load/seeded-users.json");
  const { users } = JSON.parse(readFileSync(seedPath, "utf8")) as SeedFile;

  if (!users || users.length === 0) {
    throw new Error("No seeded users found in tests/load/seeded-users.json");
  }

  const sql = getDb();
  const queue = process.env.REDIS_URL ? getPaymentQueue() : null;
  const runTag = `burst-${Date.now()}`;

  let claimedCount = 0;
  let duplicateRejectedCount = 0;
  let limitBlockedCount = 0;
  let doubleClaimDetected = 0;

  const targetCount = Math.min(burstSize, users.length);
  const jobs: Array<Promise<void>> = [];

  for (let i = 0; i < targetCount; i++) {
    const user = users[i];
    const paymentHorizonId = `${runTag}-pay-${i}`;

    const jobData: PaymentJobData = {
      userId: user.id,
      publicKey: user.publicKey,
      paymentHorizonId,
      amount: "25.0000000",
      asset: "XLM",
      from: user.publicKey,
      createdAt: new Date().toISOString(),
    };

    // Enqueue to BullMQ with deterministic jobId deduplication when Redis is configured
    if (queue) {
      jobs.push(
        queue.add(`payment:${paymentHorizonId}`, jobData, { jobId: paymentHorizonId }).then(() => undefined),
      );
    }

    // Fire two concurrent claimPayment + limitGuard reservations for the exact same paymentHorizonId
    // to verify 0 double-executions under race conditions.
    jobs.push(
      Promise.all([
        claimPayment(paymentHorizonId, user.id, sql),
        claimPayment(paymentHorizonId, user.id, sql),
      ]).then(async ([first, second]) => {
        const claims = Number(first) + Number(second);
        if (claims > 1) {
          doubleClaimDetected += 1;
        } else if (claims === 1) {
          claimedCount += 1;
          duplicateRejectedCount += 1;
        }

        const limitRes = await checkSpendingLimit(user.id, "25", "500", "2000");
        if (!limitRes.allowed) {
          limitBlockedCount += 1;
        } else if (limitRes.reserved) {
          // Release synthetic reservation so repeated load tests remain idempotent
          await rollbackSpend(user.id, "25");
        }
      }),
    );
  }

  await Promise.all(jobs);

  const duplicateTxRows = await sql`
    SELECT "txHash", COUNT(*) AS count
    FROM "AutomatedTransaction"
    GROUP BY "txHash"
    HAVING COUNT(*) > 1
  `;

  if (queue) {
    await queue.close();
  }

  const summary = {
    runTag,
    paymentsSimulated: targetCount,
    claimedCount,
    duplicateRejectedCount,
    limitBlockedCount,
    doubleClaimDetected,
    duplicateTxHashesInDb: duplicateTxRows.length,
  };

  console.log("Payment burst verification summary:", JSON.stringify(summary, null, 2));

  if (doubleClaimDetected > 0 || duplicateTxRows.length > 0) {
    throw new Error("Double-executed transaction detected during payment burst verification!");
  }
}

runBurst().catch((err) => {
  console.error("Payment burst verification failed:", err);
  process.exit(1);
});
