import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import {
  FASTIFY_LIMITS,
  drainWithTimeout,
  registerSecurityHeaders,
} from "../lib/security";

describe("HTTP Security Headers, Limits & Graceful Drain (Issue #248)", () => {
  it("emits API-safe security headers on JSON responses without conflicting CSP", async () => {
    const app = Fastify({ ...FASTIFY_LIMITS });
    registerSecurityHeaders(app);
    app.get("/health/live", async () => ({ status: "ok" }));
    await app.ready();

    try {
      const res = await app.inject({ method: "GET", url: "/health/live" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["strict-transport-security"]).toBe(
        "max-age=31536000; includeSubDomains",
      );
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["x-dns-prefetch-control"]).toBe("off");
      expect(res.headers["x-permitted-cross-domain-policies"]).toBe("none");
      expect(res.headers["cross-origin-resource-policy"]).toBe("same-site");
      expect(res.headers["content-security-policy"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("rejects payloads exceeding bodyLimit with 413 Payload Too Large", async () => {
    const app = Fastify({ ...FASTIFY_LIMITS });
    registerSecurityHeaders(app);
    app.post("/api/echo", async (request) => ({ received: Boolean(request.body) }));
    await app.ready();

    try {
      const oversized = "x".repeat(FASTIFY_LIMITS.bodyLimit + 1024);
      const res = await app.inject({
        method: "POST",
        url: "/api/echo",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ data: oversized }),
      });

      expect(res.statusCode).toBe(413);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-frame-options"]).toBe("DENY");
    } finally {
      await app.close();
    }
  });

  it("bounds graceful drain via drainWithTimeout", async () => {
    const quick = await drainWithTimeout(async () => {
      await Promise.resolve();
    }, 200);
    expect(quick).toBe(true);

    const slow = await drainWithTimeout(
      () => new Promise<void>((resolve) => setTimeout(resolve, 250)),
      20,
    );
    expect(slow).toBe(false);
  });
});
