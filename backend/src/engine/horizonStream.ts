// @ts-nocheck
/**
 * Horizon SSE Stream Listener
 *
 * Opens a real-time payment stream for each active wallet.
 * When a payment arrives:
 *   1. Process the payment DIRECTLY (primary — works without Redis)
 *   2. Save cursor to Redis for resume on restart (best-effort)
 *   3. Also enqueue to BullMQ for retry reliability (best-effort)
 *
 * Stream management:
 *   - Polls DB every 60s for new wallets with active rules
 *   - Opens one stream per unique public key
 *   - Cleans up streams for wallets with no active rules
 *   - Resumes from the last saved cursor on restart
 */

import { getHorizon } from "../stellar/horizon";
import { saveHorizonCursor, getHorizonCursor } from "../lib/redis";
import { getPaymentQueue, PaymentJobData } from "./queue";
import { processPaymentDirect } from "./processor";
import { getDb } from "../lib/db";
import { createChildLogger } from "../lib/logger";
import { recordRpcError } from "../lib/metrics";

const log = createChildLogger("horizonStream");

interface StreamHandle {
  close: () => void;
  isReconnecting?: boolean;
}

const activeStreams = new Map<string, StreamHandle>(); // publicKey → close fn
const retryDelays = new Map<string, number>(); // publicKey → current delay ms

export function getMonitoredWalletCount(): number {
  return activeStreams.size;
}

function scheduleReconnect(userId: string, publicKey: string) {
  let delay = retryDelays.get(publicKey) ?? 1000;

  const handle = activeStreams.get(publicKey);
  if (handle && !handle.isReconnecting) {
    try { handle.close(); } catch {}
  }

  const streamLog = log.child({ userId, publicKeyPrefix: publicKey.slice(0, 8) });
  streamLog.info({ delayMs: delay }, "Scheduling Horizon stream reconnect");

  const timeoutId = setTimeout(() => {
    activeStreams.delete(publicKey);
    openStream(userId, publicKey).catch((err) =>
      streamLog.error({ err: err?.message ?? String(err) }, "Reconnect openStream failed"),
    );
  }, delay);

  activeStreams.set(publicKey, {
    close: () => clearTimeout(timeoutId),
    isReconnecting: true
  });

  retryDelays.set(publicKey, Math.min(delay * 2, 60000));
}

// ── Open a single wallet stream ───────────────────────────────────────────

async function openStream(userId: string, publicKey: string) {
  if (activeStreams.has(publicKey)) return; // Already watching

  // Resume from last cursor if available
  const cursor = (await getHorizonCursor(publicKey)) ?? "now";
  const streamLog = log.child({ userId, publicKeyPrefix: publicKey.slice(0, 8) });

  streamLog.info({ cursor }, "Watching Horizon stream");

  try {
    const closeFn = getHorizon()
      .payments()
      .forAccount(publicKey)
      .cursor(cursor)
      .stream({
        onmessage: async (record: any) => {
          retryDelays.delete(publicKey); // Reset backoff on success
          // We only care about incoming payments to this wallet (XLM or USDC)
          if (record.type !== "payment") return;
          if (record.to !== publicKey) return;

          const asset = record.asset_type === "native"
            ? "XLM"
            : `${record.asset_code}:${record.asset_issuer}`;

          const msgLog = streamLog.child({ paymentHorizonId: record.id, asset });
          msgLog.info({ amount: record.amount }, "Incoming Horizon payment detected");

          // Save cursor so we can resume on restart (best-effort)
          try {
            await saveHorizonCursor(publicKey, record.paging_token);
          } catch {}

          const jobData: PaymentJobData = {
            userId,
            publicKey,
            paymentHorizonId: record.id,
            amount: record.amount,
            asset,
            from: record.from,
            createdAt: record.created_at,
          };

          // ─── PRIMARY: Process DIRECTLY without needing Redis/BullMQ ───
          try {
            const result = await processPaymentDirect(jobData);
            msgLog.info({ result }, "Direct payment processing completed");
          } catch (directErr: any) {
            msgLog.error({ err: directErr?.message }, "Direct payment processing failed");
          }

          // ─── SECONDARY: Also try BullMQ for retry reliability (best-effort) ───
          try {
            await getPaymentQueue().add(
              `payment:${record.id}`,
              jobData,
              { jobId: record.id } // deduplication — won't double-process
            );
          } catch (queueErr: any) {
            // This is fine — direct processing already ran above
            msgLog.warn({ err: queueErr?.message }, "BullMQ queue unavailable (Redis not connected)");
          }
        },
        onerror: (err: any) => {
          const msg = err?.message ?? String(err);
          // Ignore "Account not found" (unfunded testnet wallets)
          if (msg.includes("404") || msg.includes("Not Found")) return;
          recordRpcError("horizon");
          streamLog.error({ err: msg }, "Horizon stream error");

          scheduleReconnect(userId, publicKey);
        },
      });

    activeStreams.set(publicKey, { close: closeFn as unknown as () => void });

  } catch (err: any) {
    // 404 = account not funded yet — silently skip
    if (err?.response?.status === 404 || err?.message?.includes("404")) return;
    recordRpcError("horizon");
    streamLog.error({ err: err?.message }, "Failed to open Horizon stream");
    scheduleReconnect(userId, publicKey);
  }
}

// ── Sync active streams with DB ───────────────────────────────────────────

async function syncStreams() {
  const sql = getDb();

  try {
    // Get all unique public keys that have at least one active rule
    const rows = await sql`
      SELECT DISTINCT u.id, u."publicKey"
      FROM "User" u
      INNER JOIN "Rule" r ON r."userId" = u.id
      WHERE r.status = 'active'
    `;

    const activeKeys = new Set(rows.map((r: any) => r.publicKey as string));

    // Open streams for new wallets
    for (const row of rows) {
      await openStream(row.id as string, row.publicKey as string);
    }

    // Close streams for wallets that no longer have active rules
    for (const [pk, handle] of activeStreams) {
      if (!activeKeys.has(pk)) {
        log.info({ publicKeyPrefix: pk.slice(0, 8) }, "Closing stream (no active rules)");
        handle.close();
        activeStreams.delete(pk);
      }
    }

    if (rows.length > 0) {
      log.info({ activeStreamCount: activeStreams.size }, "Synced Horizon wallet streams");
    }
  } catch (err: any) {
    log.error({ err: err?.message }, "syncStreams error");
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────

export async function startHorizonStreams() {
  log.info("Starting Horizon SSE stream manager");

  // Initial sync
  await syncStreams();

  // Re-sync every 30 seconds (was 60) to pick up new wallets / paused rules faster
  const intervalId = setInterval(syncStreams, 30_000);

  // Return cleanup function
  return () => {
    clearInterval(intervalId);
    for (const [pk, handle] of activeStreams) {
      handle.close();
      activeStreams.delete(pk);
    }
    log.info("All Horizon streams closed");
  };
}
