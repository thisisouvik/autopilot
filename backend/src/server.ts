// @ts-nocheck
import "dotenv/config";
import Fastify from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";

import authRoutes from "./routes/auth";
import rulesRoutes from "./routes/rules";
import goalsRoutes from "./routes/goals";
import chatRoutes from "./routes/chat";
import transactionsRoutes from "./routes/transactions";
import accountRoutes from "./routes/account";
import autopilotRoutes from "./routes/autopilot";
import vaultRoutes from "./routes/vault";
import healthRoutes from "./routes/health";
import metricsRoutes from "./routes/metrics";
import { startEngine } from "./engine/index";
import { validateEnv } from "./config/env";
import { FASTIFY_REQUEST_ID_OPTIONS, logger } from "./lib/logger";
import { registerHttpMetricsHooks } from "./lib/metrics";
import { resolveRateLimitKey, resolveTierMax } from "./lib/rateLimit";
import {
  FASTIFY_LIMITS,
  SHUTDOWN_TIMEOUT_MS,
  drainWithTimeout,
  registerSecurityHeaders,
} from "./lib/security";

validateEnv();

const server = Fastify({
  loggerInstance: logger,
  ...FASTIFY_REQUEST_ID_OPTIONS,
  ...FASTIFY_LIMITS,
  trustProxy: true,
});

// Build allowed origins: always allow localhost in dev + any FRONTEND_URL set in env
const allowedOrigins = [
  process.env.FRONTEND_URL,
  "http://localhost:3000",
].filter(Boolean) as string[];

server.register(cors, {
  origin: (origin, cb) => {
    // Allow requests with no origin (e.g., curl, Render health checks)
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin '${origin}' not allowed`), false);
  },
  credentials: true,
});

server.register(jwt, {
  secret: process.env.JWT_SECRET!,
  cookie: {
    cookieName: "session",
    signed: false,
  },
});

server.register(cookie);

// Decode session JWT cookie best-effort before @fastify/rate-limit runs so
// authenticated requests key by wallet:<publicKey> rather than shared NAT IP.
server.addHook("onRequest", populateUserFromSession);

const rateLimitRedis = getIoredisClient();

server.register(rateLimit, {
  ...(rateLimitRedis ? { redis: rateLimitRedis } : {}),
  nameSpace: "autopilot:rl:",
  max: (request) => resolveTierMax(request),
  timeWindow: "1 minute",
  keyGenerator: (request) => resolveRateLimitKey(request),
  skipOnError: true,
  errorResponseBuilder: (_request, context) => ({
    statusCode: 429,
    error: "Too many requests. Please wait before retrying.",
    retryAfter: Math.ceil(context.ttl / 1000),
  }),
});

registerSecurityHeaders(server);
registerHttpMetricsHooks(server);

// Decorate request with user (from JWT)
declare module "@fastify/jwt" {
  interface FastifyJWT {
    user: {
      id: string;
      publicKey: string;
    };
  }
}

// Register routes
server.register(authRoutes, { prefix: "/api/auth" });
server.register(rulesRoutes, { prefix: "/api/rules" });
server.register(goalsRoutes, { prefix: "/api/goals" });
server.register(chatRoutes, { prefix: "/api/chat" });
server.register(transactionsRoutes, { prefix: "/api/transactions" });
server.register(accountRoutes, { prefix: "/api/account" });
server.register(autopilotRoutes, { prefix: "/api/autopilot" });
server.register(vaultRoutes, { prefix: "/api/vault" });
server.register(healthRoutes);
server.register(metricsRoutes);

// Root info route — helpful if you accidentally open port 3001 in a browser
server.get("/", async () => {
  return {
    name: "AutoPilot API",
    status: "running",
    version: "1.0.0",
    message: "This is the AutoPilot backend REST API. Open http://localhost:3000 to use the app.",
    endpoints: [
      "GET /health",
      "GET /health/live",
      "GET /health/ready",
      "POST /api/auth/challenge",
      "POST /api/auth/login",
      "POST /api/auth/logout",
      "GET /api/rules",
      "POST /api/rules",
      "PATCH /api/rules/:id",
      "DELETE /api/rules/:id",
      "GET /api/goals",
      "POST /api/goals",
      "GET /api/transactions",
      "GET /api/account",
      "PATCH /api/account",
      "POST /api/chat",
      "GET /api/autopilot/status",
      "POST /api/autopilot/monitor",
    ],
  };
});

// Suppress favicon.ico 404 noise
server.get("/favicon.ico", async (_: any, reply: any) => {
  reply.status(204).send();
});

const start = async () => {
  try {
    const port = process.env.PORT ? parseInt(process.env.PORT) : 3001;
    await server.listen({ port, host: "0.0.0.0" });
    server.log.info({ module: "server", port }, `Server listening on http://localhost:${port}`);

    // Start the automation engine AFTER the HTTP server is up
    const stopEngine = await startEngine();

    // Graceful shutdown on SIGTERM / SIGINT (Render, Railway, Docker)
    // Drains in-flight requests and stops background work within a bounded timeout.
    // Note: Postgres uses @neondatabase/serverless (stateless HTTP) so no TCP pool close is needed.
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;

      server.log.info(
        { module: "server", signal, timeoutMs: SHUTDOWN_TIMEOUT_MS },
        "Shutdown signal received — draining connections gracefully",
      );

      try {
        const drained = await drainWithTimeout(async () => {
          await server.close();
          await stopEngine();
        }, SHUTDOWN_TIMEOUT_MS);

        if (!drained) {
          server.log.warn(
            { module: "server", signal, timeoutMs: SHUTDOWN_TIMEOUT_MS },
            "Graceful shutdown timed out — forcing exit",
          );
          process.exit(1);
        }

        server.log.info({ module: "server", signal }, "Graceful shutdown complete");
        process.exit(0);
      } catch (err) {
        server.log.error(
          { module: "server", signal, err: err instanceof Error ? err.message : String(err) },
          "Error during graceful shutdown",
        );
        process.exit(1);
      }
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT",  () => shutdown("SIGINT"));

  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
};

start();
