import { errorMessage } from "../lib/errors";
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
import { LeaderLock, createRedisLeaderClient } from "./leaderLock";
import { createChildLogger } from "../lib/logger";

const log = createChildLogger("engine");

let engineRunning = false;
let activeQueues: string[] = [];
let leaderLockInstance: LeaderLock | null = null;

export function isEngineRunning(): boolean {
  return engineRunning;
}

export function isEngineLeader(): boolean {
  return leaderLockInstance ? leaderLockInstance.isLeader : engineRunning;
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
  let leaderCleanupFns: Array<() => void | Promise<void>> = [];
  activeQueues = [];

  // ── Start BullMQ workers (safe to run across multiple worker instances)
  if (hasRedis) {
    try {
      const { paymentWorker, cronWorker } = startWorkers();
      activeQueues = [PAYMENT_QUEUE_NAME, CRON_QUEUE_NAME];
      cleanupFns.push(async () => {
        await paymentWorker.close();
        await cronWorker.close();
      });
    } catch (err) {
      log.error({ err: errorMessage(err) }, "Failed to start workers");
    }
  }

  // ── Gate singleton watchers & cron scheduler behind distributed leader lock
  const startLeaderServices = async () => {
    const started: Array<() => void | Promise<void>> = [];

    // Start Horizon SSE stream (works without Redis, but jobs won't queue)
    try {
      const stopStreams = await startHorizonStreams();
      started.push(stopStreams);
    } catch (err) {
      log.error({ err: errorMessage(err) }, "Failed to start Horizon streams");
    }

    // Start Soroban contract event poller
    try {
      const stopSoroban = await startSorobanEventListener();
      started.push(stopSoroban);
    } catch (err) {
      log.error({ err: errorMessage(err) }, "Failed to start Soroban event poller");
    }

    // Start cron scheduler (requires Redis for queuing)
    if (hasRedis) {
      try {
        const stopScheduler = await startScheduler();
        started.push(stopScheduler);
      } catch (err) {
        log.error({ err: errorMessage(err) }, "Failed to start scheduler");
      }
    }

    leaderCleanupFns = started;
  };

  const stopLeaderServices = async () => {
    const fns = leaderCleanupFns;
    leaderCleanupFns = [];
    for (const fn of fns.reverse()) {
      try {
        await fn();
      } catch {}
    }
  };

  const leaderRedisClient = hasRedis ? createRedisLeaderClient(process.env.REDIS_URL) : null;
  const leaderLock = new LeaderLock(leaderRedisClient);
  leaderLockInstance = leaderLock;

  const stopLeaderLock = await leaderLock.start({
    onAcquired: startLeaderServices,
    onLost: stopLeaderServices,
  });

  cleanupFns.push(async () => {
    await stopLeaderLock();
    await stopLeaderServices();
    leaderLockInstance = null;
    if (leaderRedisClient) {
      try {
        await leaderRedisClient.quit?.();
      } catch {
        leaderRedisClient.disconnect?.();
      }
    }
  });

  engineRunning = true;
  log.info(
    { mode: hasRedis ? "full" : "no-redis", leader: leaderLock.isLeader },
    "AutoPilot engine running",
  );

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
