import type { FastifyInstance } from "fastify";

/**
 * Explicit Fastify HTTP server limits to guard against slowloris and
 * oversized payload attacks when running behind Caddy/reverse proxies.
 */
export const FASTIFY_LIMITS = {
  bodyLimit: 1_048_576, // 1 MiB
  requestTimeout: 30_000, // 30s
  connectionTimeout: 10_000, // 10s
  keepAliveTimeout: 5_000, // 5s
} as const;

/** Bounded time allowed for in-flight requests and engine teardown on SIGTERM/SIGINT. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * API-safe Helmet-equivalent security headers for JSON REST responses.
 * Content-Security-Policy is intentionally omitted so it does not conflict
 * with pure JSON API endpoints.
 */
export const API_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
  ["Referrer-Policy", "no-referrer"],
  ["X-DNS-Prefetch-Control", "off"],
  ["X-Download-Options", "noopen"],
  ["X-Permitted-Cross-Domain-Policies", "none"],
  ["Cross-Origin-Resource-Policy", "same-site"],
];

/**
 * Register an `onSend` hook applying production security headers to all Fastify responses.
 */
export function registerSecurityHeaders(server: FastifyInstance): void {
  server.addHook("onSend", async (_request, reply, payload) => {
    for (const [header, value] of API_SECURITY_HEADERS) {
      if (!reply.hasHeader(header)) {
        reply.header(header, value);
      }
    }
    return payload;
  });
}

/**
 * Run a graceful shutdown task with a bounded timeout so SIGTERM/SIGINT cannot hang forever.
 * Returns `true` if the drain completed within `timeoutMs`, or `false` if it timed out.
 */
export async function drainWithTimeout(
  task: () => Promise<void>,
  timeoutMs: number = SHUTDOWN_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });

  try {
    return await Promise.race([task().then(() => true as const), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
