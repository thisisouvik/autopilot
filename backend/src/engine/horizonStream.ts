import { errorMessage } from "../lib/errors";
import { isHorizonPayment } from "../types/stellar";
/**
 * Horizon Global Payment Stream Listener
 *
 * Replaces 1-SSE-stream-per-user with a single global `/payments` stream +
 * cursor-based catch-up poller:
 *   1. Maintains an in-memory `Map<publicKey, userId>` of active rule owners
 *      (refreshed every 30s and on demand via `triggerWalletSync()`).
 *   2. Opens ONE persistent Horizon SSE connection streaming `/payments` from a
 *      single shared global cursor stored in Redis/Valkey.
 *   3. Filters incoming `record.to` against the in-memory `Map` in O(1) time.
 *   4. Falls back to cursor-based HTTP catch-up polling on disconnects / gaps.
 *   5. Preserves direct-path execution (`processPaymentDirect` + `claimPayment`)
 *      and BullMQ secondary enqueue deduplicated by `jobId: record.id`.
 */

import { getHorizon } from "../stellar/horizon";
import { saveHorizonCursor, getHorizonCursor } from "../lib/redis";
import { getPaymentQueue, type PaymentJobData } from "./queue";
import { processPaymentDirect } from "./processor";
import { getDb } from "../lib/db";
import { createChildLogger } from "../lib/logger";
import { recordRpcError } from "../lib/metrics";

const log = createChildLogger("horizonStream");

export const GLOBAL_HORIZON_CURSOR_KEY = "global";
export const RULES_UPDATED_CHANNEL = "autopilot:rules:updated";
export const WALLET_SYNC_INTERVAL_MS = 30_000;
const CATCH_UP_PAGE_LIMIT = 100;
const CATCH_UP_MAX_PAGES = 5;
const MAX_RECONNECT_DELAY_MS = 60_000;
const CURSOR_FLUSH_EVERY_N = 50;

const monitoredWallets = new Map<string, string>(); // publicKey → userId

let globalStreamClose: (() => void) | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelayMs = 1_000;
let currentCursor: string | null = null;
let seenSinceFlush = 0;
let isShuttingDown = false;
let isCatchingUp = false;

export function getMonitoredWalletCount(): number {
  return monitoredWallets.size;
}

export function lookupMonitoredUser(publicKey: string): string | undefined {
  return monitoredWallets.get(publicKey);
}

/**
 * Replace the in-memory monitored wallet map atomically.
 */
export function setMonitoredWallets(
  entries: ReadonlyArray<{ publicKey: string; userId: string }>,
): void {
  monitoredWallets.clear();
  for (const entry of entries) {
    if (entry.publicKey && entry.userId) {
      monitoredWallets.set(entry.publicKey, entry.userId);
    }
  }
}

export function registerMonitoredWallet(publicKey: string, userId: string): void {
  if (publicKey && userId) {
    monitoredWallets.set(publicKey, userId);
  }
}

export function unregisterMonitoredWallet(publicKey: string): void {
  monitoredWallets.delete(publicKey);
}

async function persistGlobalCursor(token: string | undefined, force = false): Promise<void> {
  if (!token) return;
  currentCursor = token;
  seenSinceFlush++;
  if (!force && seenSinceFlush < CURSOR_FLUSH_EVERY_N) return;
  seenSinceFlush = 0;
  try {
    await saveHorizonCursor(GLOBAL_HORIZON_CURSOR_KEY, token);
  } catch {}
}

/**
 * Handle a single Horizon `/payments` record using O(1) Map lookup.
 * Returns `true` if the record matched a monitored wallet and was processed.
 */
export async function handleIncomingPaymentRecord(
  record: unknown,
  wallets: Map<string, string> = monitoredWallets,
): Promise<boolean> {
  if (!isHorizonPayment(record)) {
    return false;
  }

  const userId = wallets.get(record.to);
  if (!userId) {
    return false;
  }

  const publicKey = record.to;
  const asset =
    record.asset_type === "native"
      ? "XLM"
      : `${record.asset_code}:${record.asset_issuer}`;

  const msgLog = log.child({
    userId,
    publicKeyPrefix: publicKey.slice(0, 8),
    paymentHorizonId: record.id,
    asset,
  });
  msgLog.info({ amount: record.amount }, "Incoming Horizon payment detected");

  await persistGlobalCursor(record.paging_token, true);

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
  } catch (directErr) {
    msgLog.error({ err: errorMessage(directErr) }, "Direct payment processing failed");
  }

  // ─── SECONDARY: Also enqueue to BullMQ for retry reliability (deduped by jobId) ───
  try {
    await getPaymentQueue().add(
      `payment:${record.id}`,
      jobData,
      { jobId: record.id },
    );
  } catch (queueErr) {
    // Expected when Redis is unavailable — direct path already executed above
    msgLog.warn({ err: errorMessage(queueErr) }, "BullMQ queue unavailable (Redis not connected)");
  }

  return true;
}

// ── Fallback catch-up polling from saved global cursor ────────────────────

export async function catchUpFromCursor(): Promise<number> {
  if (isCatchingUp || isShuttingDown) return 0;
  if (!currentCursor || currentCursor === "now") return 0;

  isCatchingUp = true;
  let matched = 0;

  try {
    let cursor = currentCursor;
    for (let pageNum = 0; pageNum < CATCH_UP_MAX_PAGES; pageNum++) {
      if (isShuttingDown) break;
      const page = await getHorizon()
        .payments()
        .cursor(cursor)
        .order("asc")
        .limit(CATCH_UP_PAGE_LIMIT)
        .call();

      const records = page?.records ?? [];
      if (records.length === 0) break;

      for (const record of records) {
        if (await handleIncomingPaymentRecord(record)) {
          matched++;
        }
        if (record.paging_token) {
          cursor = record.paging_token;
          await persistGlobalCursor(cursor, false);
        }
      }

      if (records.length < CATCH_UP_PAGE_LIMIT) break;
    }

    if (currentCursor) {
      await persistGlobalCursor(currentCursor, true);
    }
  } catch (err) {
    recordRpcError("horizon");
    log.warn({ err: errorMessage(err) }, "Horizon catch-up poll failed");
  } finally {
    isCatchingUp = false;
  }

  return matched;
}

// ── Single global /payments SSE stream ────────────────────────────────────

function closeGlobalStream() {
  if (globalStreamClose) {
    try {
      globalStreamClose();
    } catch {}
    globalStreamClose = null;
  }
}

function scheduleGlobalReconnect() {
  if (isShuttingDown || reconnectTimer) return;

  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(delay * 2, MAX_RECONNECT_DELAY_MS);
  log.info({ delayMs: delay }, "Scheduling global Horizon stream reconnect");

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (isShuttingDown) return;
    void catchUpFromCursor().finally(() => {
      void openGlobalStream();
    });
  }, delay);
}

async function openGlobalStream(): Promise<void> {
  if (isShuttingDown || globalStreamClose) return;

  if (!currentCursor) {
    currentCursor = (await getHorizonCursor(GLOBAL_HORIZON_CURSOR_KEY)) ?? "now";
  }

  log.info(
    { cursor: currentCursor, monitoredWallets: monitoredWallets.size },
    "Opening single global Horizon /payments stream",
  );

  try {
    const closeFn = getHorizon()
      .payments()
      .cursor(currentCursor)
      .stream({
        onmessage: async (record) => {
          reconnectDelayMs = 1_000;
          const matched = await handleIncomingPaymentRecord(record);
          if (!matched && record?.paging_token) {
            await persistGlobalCursor(record.paging_token, false);
          }
        },
        onerror: (err: any) => {
          if (isShuttingDown) return;
          const msg = errorMessage(err);
          recordRpcError("horizon");
          log.error({ err: msg }, "Global Horizon stream error");
          closeGlobalStream();
          scheduleGlobalReconnect();
        },
      });

    globalStreamClose = closeFn as unknown as () => void;
  } catch (err) {
    recordRpcError("horizon");
    log.error({ err: errorMessage(err) }, "Failed to open global Horizon stream");
    scheduleGlobalReconnect();
  }
}

// ── Sync active monitored wallets from DB ─────────────────────────────────

export async function syncMonitoredWallets(): Promise<number> {
  const sql = getDb();

  try {
    const rows = await sql`
      SELECT DISTINCT u.id, u."publicKey"
      FROM "User" u
      INNER JOIN "Rule" r ON r."userId" = u.id
      WHERE r.status = 'active'
    `;

    const next = rows
      .filter((r: any) => r?.publicKey && r?.id)
      .map((r: any) => ({ publicKey: r.publicKey as string, userId: r.id as string }));

    setMonitoredWallets(next);
    log.info({ monitoredWallets: monitoredWallets.size }, "Synced monitored Horizon wallets");
    return monitoredWallets.size;
  } catch (err) {
    log.error({ err: errorMessage(err) }, "syncMonitoredWallets error");
    return monitoredWallets.size;
  }
}

/**
 * Trigger an immediate wallet map refresh (e.g. on rule create/update/pause).
 */
export async function triggerWalletSync(): Promise<number> {
  return syncMonitoredWallets();
}

// ── Bootstrap ─────────────────────────────────────────────────────────────

export async function startHorizonStreams() {
  isShuttingDown = false;
  reconnectDelayMs = 1_000;
  currentCursor = (await getHorizonCursor(GLOBAL_HORIZON_CURSOR_KEY)) ?? "now";

  log.info("Starting global Horizon /payments stream listener");

  // Initial wallet sync
  await syncMonitoredWallets();

  // Catch up any payments missed while offline (if we have a saved cursor)
  if (currentCursor && currentCursor !== "now") {
    await catchUpFromCursor();
  }

  // Open ONE shared SSE stream for all monitored wallets
  await openGlobalStream();

  // Refresh the monitored wallet Map periodically
  const intervalId = setInterval(() => {
    void syncMonitoredWallets();
  }, WALLET_SYNC_INTERVAL_MS);

  return () => {
    isShuttingDown = true;
    clearInterval(intervalId);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    closeGlobalStream();
    if (currentCursor && currentCursor !== "now") {
      void persistGlobalCursor(currentCursor, true);
    }
    monitoredWallets.clear();
    log.info("Global Horizon stream closed");
  };
}
