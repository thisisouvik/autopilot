import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  CRON_QUEUE_NAME,
  PAYMENT_QUEUE_NAME,
  getCronQueue,
  getPaymentQueue,
} from "../engine/queue";
import { createChildLogger } from "./logger";

const log = createChildLogger("metrics");

export type RuleExecutionStatus = "executed" | "blocked" | "failed" | "skipped";
export type UpstreamRpcService = "horizon" | "soroban_rpc" | "groq";
export type QueueJobState = "waiting" | "active" | "failed" | "delayed";

const QUEUE_STATES: readonly QueueJobState[] = ["waiting", "active", "failed", "delayed"];
const QUEUE_SCRAPE_TIMEOUT_MS = 1_500;

export const metricsRegistry = new Registry();

collectDefaultMetrics({ register: metricsRegistry });

export const httpRequestDurationSeconds = new Histogram({
  name: "http_request_duration_seconds",
  help: "Duration of HTTP requests in seconds",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

export const autopilotRuleExecutionsTotal = new Counter({
  name: "autopilot_rule_executions_total",
  help: "Total number of automation rule executions by status and asset",
  labelNames: ["status", "asset"] as const,
  registers: [metricsRegistry],
});

export const autopilotQueueJobs = new Gauge({
  name: "autopilot_queue_jobs",
  help: "Current number of BullMQ jobs by queue and state",
  labelNames: ["queue", "state"] as const,
  registers: [metricsRegistry],
});

export const autopilotRpcErrorsTotal = new Counter({
  name: "autopilot_rpc_errors_total",
  help: "Total number of upstream service errors by upstream",
  labelNames: ["service"] as const,
  registers: [metricsRegistry],
});

// Initialize known zero series so Prometheus queries return predictable series immediately.
for (const service of ["horizon", "soroban_rpc", "groq"] as const) {
  autopilotRpcErrorsTotal.labels({ service }).inc(0);
}
for (const queue of [PAYMENT_QUEUE_NAME, CRON_QUEUE_NAME]) {
  for (const state of QUEUE_STATES) {
    autopilotQueueJobs.labels({ queue, state }).set(0);
  }
}

/**
 * Record an automation rule execution outcome with normalized asset label.
 */
export function recordRuleExecution(
  status: RuleExecutionStatus,
  asset?: string | null,
): void {
  const normalizedAsset =
    asset === "XLM" || asset === "USDC" ? asset : "unknown";
  autopilotRuleExecutionsTotal.labels({ status, asset: normalizedAsset }).inc();
}

/**
 * Record an upstream RPC / AI provider error.
 */
export function recordRpcError(service: UpstreamRpcService): void {
  autopilotRpcErrorsTotal.labels({ service }).inc();
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Queue metrics scrape timed out")), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Refresh BullMQ queue depth gauges prior to rendering /metrics.
 * Fails gracefully when Redis is unconfigured or unreachable.
 */
export async function refreshQueueMetrics(): Promise<void> {
  if (!process.env.REDIS_URL) {
    for (const queue of [PAYMENT_QUEUE_NAME, CRON_QUEUE_NAME]) {
      for (const state of QUEUE_STATES) {
        autopilotQueueJobs.labels({ queue, state }).set(0);
      }
    }
    return;
  }

  const queues = [
    { name: PAYMENT_QUEUE_NAME, instance: getPaymentQueue() },
    { name: CRON_QUEUE_NAME, instance: getCronQueue() },
  ];

  await Promise.all(
    queues.map(async ({ name, instance }) => {
      try {
        const counts = await withTimeout(
          instance.getJobCounts("waiting", "active", "failed", "delayed"),
          QUEUE_SCRAPE_TIMEOUT_MS,
        );
        for (const state of QUEUE_STATES) {
          const count = counts[state] ?? 0;
          autopilotQueueJobs.labels({ queue: name, state }).set(count);
        }
      } catch (err) {
        log.warn(
          { queue: name, err: err instanceof Error ? err.message : String(err) },
          "Failed to collect BullMQ queue metrics",
        );
      }
    }),
  );
}

const requestStartTimes = new WeakMap<FastifyRequest, bigint>();

/**
 * Register Fastify lifecycle hooks to observe request duration in seconds.
 */
export function registerHttpMetricsHooks(server: FastifyInstance): void {
  server.addHook("onRequest", async (request: FastifyRequest) => {
    requestStartTimes.set(request, process.hrtime.bigint());
  });

  server.addHook("onResponse", async (request: FastifyRequest, reply: FastifyReply) => {
    const startNs = requestStartTimes.get(request);
    if (startNs === undefined) return;

    const route = request.routeOptions?.url ?? "unmatched";
    const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
    httpRequestDurationSeconds
      .labels({
        method: request.method,
        route,
        status_code: String(reply.statusCode),
      })
      .observe(durationSeconds);
  });
}
