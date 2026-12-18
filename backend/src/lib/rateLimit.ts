import type { FastifyReply, FastifyRequest } from "fastify";
import { checkRateLimit } from "./redis";

function envPositiveInt(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const RATE_LIMIT_TIERS = {
  global: {
    get max() {
      return envPositiveInt("RATE_LIMIT_GLOBAL_MAX", 100);
    },
    windowSecs: 60,
  },
  auth: {
    get max() {
      return envPositiveInt("RATE_LIMIT_AUTH_MAX", 10);
    },
    windowSecs: 60,
  },
  chat: {
    get max() {
      return envPositiveInt("RATE_LIMIT_CHAT_MAX", 15);
    },
    windowSecs: 60,
  },
  balance: {
    get max() {
      return envPositiveInt("RATE_LIMIT_BALANCE_MAX", 30);
    },
    windowSecs: 60,
  },
} as const;

/**
 * Best-effort JWT verification hook run in `onRequest` BEFORE `@fastify/rate-limit`.
 * Populates `request.user` when a valid `session` cookie or Bearer token is present
 * so `resolveRateLimitKey` keys by `wallet:<publicKey>` instead of collapsing all
 * users behind a shared NAT IP into the same `ip:<address>` bucket.
 * Invalid or missing tokens are silently ignored; route-level `verifyAuth` enforces auth.
 */
export async function populateUserFromSession(request: FastifyRequest): Promise<void> {
  const existing = (request as { user?: { publicKey?: string } }).user;
  if (existing?.publicKey) {
    return;
  }

  const cookies = (request as { cookies?: Record<string, string | undefined> }).cookies;
  const authHeader = request.headers?.authorization;
  if (!cookies?.session && !authHeader) {
    return;
  }

  const jwtVerify = (request as { jwtVerify?: () => Promise<unknown> }).jwtVerify;
  if (typeof jwtVerify !== "function") {
    return;
  }

  try {
    await jwtVerify.call(request);
  } catch {
    // Best-effort only: let route-level verifyAuth handle invalid/expired tokens.
  }
}

/**
 * Derive a per-wallet rate limit key when available, falling back to client IP.
 */
export function resolveRateLimitKey(request: FastifyRequest): string {
  const user = (request as { user?: { publicKey?: string } }).user;
  if (user?.publicKey) {
    return `wallet:${user.publicKey}`;
  }

  const url = request.url ?? "";
  if (url.startsWith("/api/auth")) {
    const body = request.body as { publicKey?: unknown } | undefined;
    if (typeof body?.publicKey === "string" && body.publicKey.trim()) {
      return `wallet:${body.publicKey.trim()}`;
    }
  }

  return `ip:${request.ip ?? "unknown"}`;
}

/**
 * Resolve tiered max requests per minute for @fastify/rate-limit.
 */
export function resolveTierMax(request: FastifyRequest): number {
  const url = request.url ?? "";
  if (url.startsWith("/api/auth")) {
    return RATE_LIMIT_TIERS.auth.max;
  }
  if (url.startsWith("/api/chat")) {
    return RATE_LIMIT_TIERS.chat.max;
  }
  if (url.startsWith("/api/vault") && url.includes("/balance")) {
    return RATE_LIMIT_TIERS.balance.max;
  }
  return RATE_LIMIT_TIERS.global.max;
}

/**
 * Enforce a Valkey/Redis sliding-window rate limit and write standard headers.
 * Returns false (after sending 429) when the limit is exceeded.
 */
export async function enforceSlidingRateLimit(
  reply: FastifyReply,
  key: string,
  maxRequests: number,
  windowSecs: number,
  errorMessage: string,
): Promise<boolean> {
  try {
    const result = await checkRateLimit(key, maxRequests, windowSecs);
    reply.header("X-RateLimit-Limit", String(maxRequests));
    reply.header("X-RateLimit-Remaining", String(result.remaining));

    if (!result.allowed) {
      const retryAfter = result.retryAfterSeconds && result.retryAfterSeconds > 0
        ? result.retryAfterSeconds
        : windowSecs;
      reply.header("Retry-After", String(retryAfter));
      await reply.status(429).send({
        error: errorMessage,
        retryAfterSeconds: retryAfter,
      });
      return false;
    }

    return true;
  } catch {
    // Fail open on unexpected rate-limit telemetry errors so requests aren't dropped.
    return true;
  }
}
