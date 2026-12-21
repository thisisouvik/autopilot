import { errorMessage } from "../lib/errors";
import { createChildLogger } from "../lib/logger";
import { getRedis } from "../lib/redis";

const log = createChildLogger("worker:heartbeat");

export const WORKER_HEARTBEAT_KEY = "worker:heartbeat";
export const WORKER_HEARTBEAT_INTERVAL_MS = 15_000;
export const WORKER_HEARTBEAT_TTL_SECONDS = 45;
export const WORKER_HEARTBEAT_STALE_MS = 45_000;

export interface WorkerHeartbeat {
  readonly timestamp: string;
  readonly leader: boolean;
  readonly activeQueues: string[];
  readonly monitoredWallets: number;
}

export interface HeartbeatDependencies {
  leader?: () => boolean;
  activeQueues?: () => string[];
  monitoredWallets?: () => number;
}

/**
 * Construct a worker heartbeat payload reflecting live worker state.
 */
export function buildWorkerHeartbeat(deps: HeartbeatDependencies = {}): WorkerHeartbeat {
  return {
    timestamp: new Date().toISOString(),
    leader: deps.leader ? deps.leader() : true,
    activeQueues: deps.activeQueues ? deps.activeQueues() : [],
    monitoredWallets: deps.monitoredWallets ? deps.monitoredWallets() : 0,
  };
}

/**
 * Persist the worker heartbeat payload in Valkey/Redis with a 45s TTL.
 */
export async function writeWorkerHeartbeat(payload: WorkerHeartbeat): Promise<boolean> {
  const redis = getRedis();
  if (!redis) {
    return false;
  }

  try {
    await redis.set(WORKER_HEARTBEAT_KEY, JSON.stringify(payload), {
      ex: WORKER_HEARTBEAT_TTL_SECONDS,
    });
    return true;
  } catch (err) {
    log.warn(
      { err: errorMessage(err) },
      "Failed to write worker heartbeat",
    );
    return false;
  }
}

/**
 * Delete the worker heartbeat key so graceful shutdown is immediately visible in /health/ready.
 */
export async function clearWorkerHeartbeat(): Promise<void> {
  const redis = getRedis();
  if (!redis) {
    return;
  }

  try {
    await redis.del(WORKER_HEARTBEAT_KEY);
  } catch (err) {
    log.warn(
      { err: errorMessage(err) },
      "Failed to clear worker heartbeat",
    );
  }
}

/**
 * Start writing worker heartbeats immediately and then every 15 seconds.
 * Returns a stop function that cancels the interval and clears the heartbeat key.
 */
export function startWorkerHeartbeat(
  deps: HeartbeatDependencies = {},
  intervalMs = WORKER_HEARTBEAT_INTERVAL_MS,
): () => Promise<void> {
  let stopped = false;
  let inFlight = false;

  const beat = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      await writeWorkerHeartbeat(buildWorkerHeartbeat(deps));
    } finally {
      inFlight = false;
    }
  };

  // Emit initial heartbeat immediately so readiness checks see the worker without waiting 15s.
  void beat();

  const timer = setInterval(() => {
    void beat();
  }, intervalMs);

  return async () => {
    stopped = true;
    clearInterval(timer);
    await clearWorkerHeartbeat();
  };
}
