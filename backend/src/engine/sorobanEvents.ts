import { errorMessage } from "../lib/errors";
/**
 * Soroban RPC Contract Event Ingest & Indexer
 *
 * Polls the Soroban RPC endpoint for contract events emitted by user vaults.
 * Ingests:
 *   - "init": Vault initialized on-chain
 *   - "withdraw": User wallet withdrawal
 *   - "execute": Engine rule-based execution
 *
 * Automatically:
 *   1. Reconciles live vault balances in the database
 *   2. Logs activity in AutomatedTransaction (deduplicated by txHash)
 *   3. Persists cursor (latestSyncedLedger) in Redis/DB for resilient restarts
 */

import { rpc, scValToNative } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, SOROBAN_RPC_URL, VAULT_CONTRACT_ID } from "../config/network";
import { getDb } from "../lib/db";
import { saveSorobanLedger, getSorobanLedger } from "../lib/redis";
import { safeCacheDel } from "../lib/cache";
import { recordRpcError } from "../lib/metrics";
import { XLM_ASSET, USDC_ASSET } from "../stellar/horizon";
import { getVaultBalance } from "../stellar/vault";
import { createChildLogger } from "../lib/logger";
import { CircuitBreaker } from "../lib/circuitBreaker";

const log = createChildLogger("sorobanEvents");

/** Soroban RPC caps `contractIds` per event filter (typically 5). */
export const MAX_CONTRACTS_PER_FILTER = 5;
/** Delay between completed poll cycles (non-overlapping recursive setTimeout). */
export const SOROBAN_POLL_INTERVAL_MS = 5_000;

/**
 * Deduplicate and split contract IDs into RPC-safe chunks.
 */
export function chunkContractIds(
  contractIds: string[],
  chunkSize: number = MAX_CONTRACTS_PER_FILTER
): string[][] {
  const safeSize = Math.max(1, chunkSize);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of contractIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += safeSize) {
    chunks.push(unique.slice(i, i + safeSize));
  }
  return chunks;
}

/**
 * Resolve a Soroban SAC token contract address to its asset code ("XLM" or "USDC").
 * Defaults to "XLM" when missing or unrecognized.
 */
export function resolveAssetFromTokenAddress(tokenAddress?: string | null): "XLM" | "USDC" {
  if (!tokenAddress || typeof tokenAddress !== "string") {
    return "XLM";
  }
  const normalized = tokenAddress.trim().toUpperCase();
  const usdcSacId = USDC_ASSET.contractId(NETWORK_PASSPHRASE).toUpperCase();
  if (normalized === usdcSacId) {
    return "USDC";
  }
  const xlmSacId = XLM_ASSET.contractId(NETWORK_PASSPHRASE).toUpperCase();
  if (normalized === xlmSacId) {
    return "XLM";
  }
  return "XLM";
}

export const sorobanCircuitBreaker = new CircuitBreaker({
  name: "soroban_rpc",
  failureThreshold: 5,
  resetTimeoutMs: 30_000,
  maxRetries: 1,
  baseDelayMs: 150,
});

export interface ParsedSorobanEvent {
  contractId: string;
  type: "init" | "withdraw" | "execute" | "unknown";
  data: any;
  txHash: string;
  ledger: number;
}

/**
 * Safely parse a raw Soroban RPC event into structured data.
 */
export function parseContractEvent(event: any): ParsedSorobanEvent {
  const contractId = event.contractId ?? "";
  const txHash = event.txHash ?? event.id ?? "";
  const ledger = event.ledger ?? 0;

  let topic0 = "";
  try {
    if (Array.isArray(event.topic) && event.topic.length > 0) {
      const rawT0 = event.topic[0];
      const nativeT0 = typeof rawT0 === "string" ? rawT0 : scValToNative(rawT0);
      topic0 = String(nativeT0).toLowerCase();
    }
  } catch {
    topic0 = "";
  }

  let nativeVal: any = null;
  try {
    if (Array.isArray(event.value)) {
      nativeVal = event.value;
    } else if (event.value) {
      nativeVal = typeof event.value === "string" && !event.value.startsWith("A")
        ? event.value
        : scValToNative(event.value);
    }
  } catch {
    nativeVal = event.value ?? null;
  }

  if (topic0.includes("withdraw")) {
    const owner = Array.isArray(nativeVal) ? nativeVal[0] : nativeVal?.owner ?? null;
    const rawAmount = Array.isArray(nativeVal) ? nativeVal[1] : nativeVal?.amount ?? 0;
    const tokenAddress = Array.isArray(nativeVal) ? nativeVal[2] : nativeVal?.token_address ?? null;

    return {
      contractId,
      type: "withdraw",
      data: { owner, rawAmount, tokenAddress },
      txHash,
      ledger,
    };
  }

  if (topic0.includes("execute")) {
    const recipient = Array.isArray(nativeVal) ? nativeVal[0] : nativeVal?.recipient ?? null;
    const rawAmount = Array.isArray(nativeVal) ? nativeVal[1] : nativeVal?.amount ?? 0;
    const tokenAddress = Array.isArray(nativeVal) ? nativeVal[2] : nativeVal?.token_address ?? null;
    const memo = Array.isArray(nativeVal) ? nativeVal[3] : nativeVal?.memo ?? "";

    return {
      contractId,
      type: "execute",
      data: { recipient, rawAmount, tokenAddress, memo: String(memo) },
      txHash,
      ledger,
    };
  }

  if (topic0.includes("init")) {
    const owner = Array.isArray(nativeVal) ? nativeVal[0] : nativeVal?.owner ?? null;
    const engine = Array.isArray(nativeVal) ? nativeVal[1] : nativeVal?.engine ?? null;

    return {
      contractId,
      type: "init",
      data: { owner, engine },
      txHash,
      ledger,
    };
  }

  return {
    contractId,
    type: "unknown",
    data: nativeVal,
    txHash,
    ledger,
  };
}

/**
 * Format raw stroop amount (e.g. 10000000n -> "1.0000000")
 */
function formatStroopAmount(raw: any): string {
  if (raw === null || raw === undefined) return "0.0000000";
  const num = typeof raw === "bigint" ? Number(raw) : Number(raw);
  const units = num / 10000000;
  return units.toFixed(7);
}

/**
 * Perform a single poll cycle across registered Soroban contracts.
 * Batches `contractIds` sequentially into RPC-safe chunks (<= MAX_CONTRACTS_PER_FILTER).
 */
export async function pollSorobanEventsOnce(
  server: rpc.Server,
  sql: any,
  contractIds: string[],
  startLedger: number
): Promise<{ eventsProcessed: number; latestLedger: number }> {
  const chunks = chunkContractIds(contractIds, MAX_CONTRACTS_PER_FILTER);
  if (chunks.length === 0) {
    return { eventsProcessed: 0, latestLedger: startLedger };
  }

  const rawEvents: any[] = [];
  let latestLedger = startLedger;

  for (const chunk of chunks) {
    let response: any;
    try {
      response = await sorobanCircuitBreaker.execute(() =>
        server.getEvents({
          startLedger,
          filters: [
            {
              type: "contract",
              contractIds: chunk,
            },
          ],
          limit: 100,
        }),
      );
    } catch (err) {
      recordRpcError("soroban_rpc");
      log.warn(
        { startLedger, chunkSize: chunk.length, err: errorMessage(err) },
        "Failed to getEvents from Soroban RPC"
      );
      continue;
    }

    if (typeof response?.latestLedger === "number" && response.latestLedger > latestLedger) {
      latestLedger = response.latestLedger;
    }
    const chunkEvents = response?.events ?? [];
    if (chunkEvents.length > 0) {
      rawEvents.push(...chunkEvents);
    }
  }

  if (rawEvents.length === 0) {
    return { eventsProcessed: 0, latestLedger };
  }

  let processedCount = 0;

  for (const raw of rawEvents) {
    const parsed = parseContractEvent(raw);
    if (parsed.type === "unknown") continue;

    const eventLog = log.child({
      eventType: parsed.type,
      contractId: parsed.contractId,
      txHash: parsed.txHash,
      ledger: parsed.ledger,
    });
    eventLog.info("Ingested Soroban contract event");

    // Find linked vault in database
    const vaultRows = await sql`
      SELECT id, "userId", type, "publicKey"
      FROM "Vault"
      WHERE "publicKey" = ${parsed.contractId}
      LIMIT 1
    `;

    if (vaultRows.length === 0) {
      eventLog.info("Contract not linked to a user vault — skipping DB record");
      continue;
    }

    const vault = vaultRows[0];
    const vaultEventLog = eventLog.child({ userId: vault.userId, vaultId: vault.id });
    const amountStr = formatStroopAmount(parsed.data.rawAmount);
    const asset = resolveAssetFromTokenAddress(parsed.data.tokenAddress);
    const memoText = parsed.data.memo ?? `Soroban ${parsed.type}`;

    // 1. Log activity in AutomatedTransaction (idempotent on txHash)
    if (parsed.type === "withdraw" || parsed.type === "execute") {
      try {
        await sql`
          INSERT INTO "AutomatedTransaction"
            (id, "userId", amount, type, asset, memo, "txHash", "createdAt")
          VALUES
            (gen_random_uuid(), ${vault.userId}::uuid, ${amountStr}, ${parsed.type}, ${asset}, ${memoText}, ${parsed.txHash}, NOW())
          ON CONFLICT ("txHash") DO NOTHING
        `;
      } catch (insertErr) {
        vaultEventLog.warn({ err: errorMessage(insertErr) }, "Failed to insert AutomatedTransaction for Soroban event");
      }
    }

    // 2. Invalidate cached balance & reconcile on-chain balance in Vault record
    try {
      await safeCacheDel(`stellar:balances:${vault.publicKey}`);
      const balance = await getVaultBalance(vault.publicKey, server);
      await sql`
        UPDATE "Vault"
        SET
          "xlmBalance" = ${balance.xlm.toFixed(7)},
          "usdcBalance" = ${balance.usdc.toFixed(7)},
          "updatedAt" = NOW()
        WHERE id = ${vault.id}::uuid
      `;
      vaultEventLog.info({ xlm: balance.xlm, usdc: balance.usdc, asset }, "Reconciled Soroban vault balance");
    } catch (balErr) {
      vaultEventLog.warn({ err: errorMessage(balErr) }, "Failed to reconcile Soroban vault balance");
    }

    processedCount++;
  }

  return { eventsProcessed: processedCount, latestLedger };
}

/**
 * Start the Soroban event listener poller service.
 * Uses a non-overlapping recursive setTimeout loop so slow RPC responses never stack polls.
 */
export async function startSorobanEventListener(): Promise<() => void> {
  const server = new rpc.Server(SOROBAN_RPC_URL, { allowHttp: true });
  const sql = getDb();

  log.info({ sorobanRpcUrl: SOROBAN_RPC_URL }, "Starting Soroban contract event poller");

  let isRunning = true;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let currentLedger: number | null = await getSorobanLedger("global");

  if (!currentLedger) {
    try {
      const latest = await server.getLatestLedger();
      currentLedger = Math.max(1, (latest.sequence ?? 0) - 10);
    } catch {
      recordRpcError("soroban_rpc");
      currentLedger = 1;
    }
  }

  const scheduleNextPoll = () => {
    if (!isRunning) return;
    pollTimer = setTimeout(runPoll, SOROBAN_POLL_INTERVAL_MS);
  };

  const runPoll = async () => {
    if (!isRunning) return;

    try {
      // Query all deployed smart contract vaults
      const contractVaults = await sql`
        SELECT DISTINCT "publicKey" FROM "Vault"
        WHERE "publicKey" LIKE 'C%'
      `;

      const contractIds: string[] = contractVaults.map((v) => v.publicKey);
      if (VAULT_CONTRACT_ID && !contractIds.includes(VAULT_CONTRACT_ID)) {
        contractIds.push(VAULT_CONTRACT_ID);
      }

      if (contractIds.length > 0) {
        const result = await pollSorobanEventsOnce(server, sql, contractIds, currentLedger!);
        if (result.latestLedger > currentLedger!) {
          currentLedger = result.latestLedger;
          await saveSorobanLedger("global", currentLedger).catch(() => {});
        }
      }
    } catch (err) {
      log.error({ err: errorMessage(err) }, "Soroban event poller error");
    } finally {
      scheduleNextPoll();
    }
  };

  scheduleNextPoll();

  return () => {
    isRunning = false;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    log.info("Soroban event poller stopped");
  };
}
