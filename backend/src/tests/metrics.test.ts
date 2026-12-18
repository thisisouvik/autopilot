import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const mockGetPaymentCounts = vi.fn(async () => ({
  waiting: 3,
  active: 1,
  failed: 2,
  delayed: 4,
}));

const mockGetCronCounts = vi.fn(async () => ({
  waiting: 1,
  active: 0,
  failed: 0,
  delayed: 5,
}));

vi.mock("../engine/queue", () => ({
  PAYMENT_QUEUE_NAME: "autopilot-payment-events",
  CRON_QUEUE_NAME: "autopilot-cron-rules",
  getPaymentQueue: () => ({ getJobCounts: mockGetPaymentCounts }),
  getCronQueue: () => ({ getJobCounts: mockGetCronCounts }),
}));

import metricsRoutes, { isInternalIp } from "../routes/metrics";
import {
  recordRuleExecution,
  recordRpcError,
  registerHttpMetricsHooks,
} from "../lib/metrics";

describe("Prometheus /metrics Endpoint & Instrumentation (Issue #227)", () => {
  let server: FastifyInstance;
  const originalMetricsSecret = process.env.METRICS_SECRET;
  const originalEngineSecret = process.env.ENGINE_SECRET;
  const originalRedisUrl = process.env.REDIS_URL;

  beforeAll(async () => {
    server = Fastify({ trustProxy: true });
    registerHttpMetricsHooks(server);
    await server.register(metricsRoutes);
    server.get("/api/ping", async () => ({ ok: true }));
    await server.ready();
  });

  afterAll(async () => {
    await server.close();
    if (originalMetricsSecret === undefined) delete process.env.METRICS_SECRET;
    else process.env.METRICS_SECRET = originalMetricsSecret;
    if (originalEngineSecret === undefined) delete process.env.ENGINE_SECRET;
    else process.env.ENGINE_SECRET = originalEngineSecret;
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;
  });

  beforeEach(() => {
    process.env.METRICS_SECRET = "super-metrics-token-123";
    delete process.env.REDIS_URL;
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
  });

  it("identifies internal vs external IP addresses accurately", () => {
    expect(isInternalIp("127.0.0.1")).toBe(true);
    expect(isInternalIp("::1")).toBe(true);
    expect(isInternalIp("::ffff:127.0.0.1")).toBe(true);
    expect(isInternalIp("10.0.1.5")).toBe(true);
    expect(isInternalIp("172.18.0.4")).toBe(true);
    expect(isInternalIp("192.168.1.25")).toBe(true);
    expect(isInternalIp("203.0.113.10")).toBe(false);
    expect(isInternalIp("8.8.8.8")).toBe(false);
  });

  it("rejects unauthenticated external requests (direct or proxied)", async () => {
    const directExternal = await server.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "203.0.113.10",
    });
    expect(directExternal.statusCode).toBe(401);

    const proxiedExternal = await server.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "172.18.0.2",
      headers: {
        "x-forwarded-for": "203.0.113.42",
      },
    });
    expect(proxiedExternal.statusCode).toBe(401);

    const wrongToken = await server.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "203.0.113.10",
      headers: {
        authorization: "Bearer wrong-token",
      },
    });
    expect(wrongToken.statusCode).toBe(401);
  });

  it("allows external requests with valid METRICS_SECRET token", async () => {
    const bearerRes = await server.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "203.0.113.10",
      headers: {
        authorization: "Bearer super-metrics-token-123",
      },
    });
    expect(bearerRes.statusCode).toBe(200);
    expect(bearerRes.headers["content-type"]).toContain("text/plain");

    const headerRes = await server.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "203.0.113.10",
      headers: {
        "x-metrics-secret": "super-metrics-token-123",
      },
    });
    expect(headerRes.statusCode).toBe(200);
  });

  it("exports Prometheus metrics including HTTP latency, rule executions, queue depths, and RPC errors", async () => {
    process.env.REDIS_URL = "redis://valkey:6379";

    // Trigger HTTP latency observation
    const pingRes = await server.inject({ method: "GET", url: "/api/ping" });
    expect(pingRes.statusCode).toBe(200);

    // Trigger rule execution & RPC error counters
    recordRuleExecution("executed", "XLM");
    recordRuleExecution("blocked", "USDC");
    recordRuleExecution("failed", "XLM");
    recordRuleExecution("skipped", "USDC");
    recordRpcError("horizon");
    recordRpcError("soroban_rpc");
    recordRpcError("groq");

    const metricsRes = await server.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "127.0.0.1",
    });

    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.headers["content-type"]).toContain("text/plain");

    const body = metricsRes.payload;
    expect(body).toContain("# HELP http_request_duration_seconds");
    expect(body).toContain('route="/api/ping",status_code="200"');

    expect(body).toContain("# HELP autopilot_rule_executions_total");
    expect(body).toContain('autopilot_rule_executions_total{status="executed",asset="XLM"} 1');
    expect(body).toContain('autopilot_rule_executions_total{status="blocked",asset="USDC"} 1');

    expect(body).toContain("# HELP autopilot_queue_jobs");
    expect(body).toContain(
      'autopilot_queue_jobs{queue="autopilot-payment-events",state="waiting"} 3',
    );
    expect(body).toContain(
      'autopilot_queue_jobs{queue="autopilot-cron-rules",state="delayed"} 5',
    );

    expect(body).toContain("# HELP autopilot_rpc_errors_total");
    expect(body).toContain('autopilot_rpc_errors_total{service="horizon"} 1');
    expect(body).toContain('autopilot_rpc_errors_total{service="soroban_rpc"} 1');
    expect(body).toContain('autopilot_rpc_errors_total{service="groq"} 1');

    // Default Node.js metrics
    expect(body).toContain("process_cpu_");
    expect(body).toContain("nodejs_eventloop_lag_");
  });
});
