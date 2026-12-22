import "dotenv/config";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateEnv } from "./config/env";
import { startEngine, getActiveQueues, isEngineRunning } from "./engine/index";
import { getMonitoredWalletCount } from "./engine/horizonStream";
import { startWorkerHeartbeat } from "./engine/heartbeat";
import { createChildLogger } from "./observability/logger";

const log = createChildLogger("worker");

/**
 * Boot the standalone AutoPilot automation worker and periodic Valkey/Redis heartbeat writer.
 * Returns a graceful shutdown handler that clears the heartbeat before stopping the engine.
 */
export async function startWorker(): Promise<(signal?: string) => Promise<void>> {
  validateEnv();
  log.info("Starting AutoPilot automation worker");

  const stopEngine = await startEngine();
  const stopHeartbeat = startWorkerHeartbeat({
    leader: () => isEngineRunning(),
    activeQueues: () => getActiveQueues(),
    monitoredWallets: () => getMonitoredWalletCount(),
  });

  let shuttingDown = false;

  return async (signal?: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    log.info({ signal }, "Worker shutdown signal received — shutting down gracefully");
    await stopHeartbeat();
    await stopEngine();
    log.info("AutoPilot worker shutdown complete");
  };
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  startWorker()
    .then((shutdown) => {
      const handleSignal = (signal: string) => {
        shutdown(signal)
          .then(() => process.exit(0))
          .catch((err) => {
            log.error(
              { err: err instanceof Error ? err.message : String(err) },
              "Worker shutdown failed",
            );
            process.exit(1);
          });
      };

      process.on("SIGTERM", () => handleSignal("SIGTERM"));
      process.on("SIGINT", () => handleSignal("SIGINT"));
    })
    .catch((err) => {
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "Failed to start AutoPilot worker",
      );
      process.exit(1);
    });
}
