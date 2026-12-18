// @ts-nocheck
/**
 * Engine Bootstrap
 *
 * Starts all automation components in the correct order:
 *   1. BullMQ workers (processor)
 *   2. Horizon SSE stream listener
 *   3. Cron scheduler
 *
 * If REDIS_URL is not configured, logs a warning and skips
 * queue-dependent features (SSE stream still works via polling).
 */

import { startWorkers } from "./processor";
import { startHorizonStreams } from "./horizonStream";
import { startScheduler } from "./scheduler";
import { startSorobanEventListener } from "./sorobanEvents";
import { PAYMENT_QUEUE_NAME, CRON_QUEUE_NAME } from "./queue";
import { createChildLogger } from "../lib/logger";

const log = createChildLogger("engine");

let engineRunning = false;
let activeQueues: string[] = [];

export function isEngineRunning(): boolean {
  return engineRunning;
}

export function getActiveQueues(): string[] {
  return [...activeQueues];
}

export async function startEngine() {
  const hasRedis = !!process.env.REDIS_URL;

  if (!hasRedis) {
    log.warn(
      "REDIS_URL not set — BullMQ job queue and cron scheduler disabled. Set REDIS_URL in backend/.env to enable full automation.",
    );
  }

  const cleanupFns: Array<() => void | Promise<void>> = [];
  activeQueues = [];

  // ── Start BullMQ workers (requires Redis)
  if (hasRedis) {
    try {
      const { paymentWorker, cronWorker } = startWorkers();
      activeQueues = [PAYMENT_QUEUE_NAME, CRON_QUEUE_NAME];
      cleanupFns.push(async () => {
        await paymentWorker.close();
        await cronWorker.close();
      });
    } catch (err: any) {
      log.error({ err: err?.message ?? err }, "Failed to start workers");
    }
  }

  // ── Start Horizon SSE stream (works without Redis, but jobs won't queue)
  try {
    const stopStreams = await startHorizonStreams();
    cleanupFns.push(stopStreams);
  } catch (err: any) {
    log.error({ err: err?.message ?? err }, "Failed to start Horizon streams");
  }

  // ── Start Soroban contract event poller
  try {
    const stopSoroban = await startSorobanEventListener();
    cleanupFns.push(stopSoroban);
  } catch (err: any) {
    log.error({ err: err?.message ?? err }, "Failed to start Soroban event poller");
  }

  // ── Start cron scheduler (requires Redis for queuing)
  if (hasRedis) {
    try {
      const stopScheduler = await startScheduler();
      cleanupFns.push(stopScheduler);
    } catch (err: any) {
      log.error({ err: err?.message ?? err }, "Failed to start scheduler");
    }
  }

  engineRunning = true;
  log.info({ mode: hasRedis ? "full" : "no-redis" }, "AutoPilot engine running");

  // Return cleanup function for graceful shutdown
  return async () => {
    log.info("Shutting down engine");
    engineRunning = false;
    activeQueues = [];
    for (const fn of cleanupFns.reverse()) {
      try { await fn(); } catch {}
    }
    log.info("Engine shutdown complete");
  };
}
