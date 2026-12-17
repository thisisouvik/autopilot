import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyLoggerOptions,
  type FastifyRequest,
} from "fastify";
import type { PinoLoggerOptions } from "fastify/types/logger";

export const REDACT_PATHS: string[] = [
  "req.headers.cookie",
  "req.headers.authorization",
  'req.headers["x-engine-secret"]',
  "headers.cookie",
  "headers.authorization",
  'headers["x-engine-secret"]',
  "cookie",
  "authorization",
  "encryptedSecret",
  "*.encryptedSecret",
  "*.*.encryptedSecret",
  "secretKey",
  "*.secretKey",
  "*.*.secretKey",
  "signedTxXdr",
  "*.signedTxXdr",
  "*.*.signedTxXdr",
];

export interface LoggerBuildOptions {
  level?: string;
  env?: string;
  module?: string;
  stream?: Writable;
}

function createReadableDevStream(): Writable {
  return new Writable({
    write(chunk, _encoding, callback) {
      const line = chunk.toString("utf8").trim();
      if (!line) {
        callback();
        return;
      }

      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        const { level, time, module: mod, reqId, msg, ...rest } = entry;
        const levelLabel = String(level ?? "info").toUpperCase();
        const timestamp = typeof time === "string" ? time : new Date().toISOString();
        const tags = [
          mod ? `module=${String(mod)}` : null,
          reqId ? `reqId=${String(reqId)}` : null,
        ]
          .filter(Boolean)
          .join(" ");
        const restJson = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : "";

        process.stdout.write(
          `[${timestamp}] ${levelLabel}${tags ? ` (${tags})` : ""}: ${String(msg ?? "")}${restJson}\n`,
        );
      } catch {
        process.stdout.write(`${line}\n`);
      }

      callback();
    },
  });
}

/**
 * Build Fastify-compatible Pino logger options with strict secret redaction,
 * ISO timestamps, string level labels, and dev/prod formatting.
 */
export function buildLoggerOptions(
  options: LoggerBuildOptions = {},
): FastifyLoggerOptions & PinoLoggerOptions {
  const env = options.env ?? process.env.NODE_ENV ?? "development";
  const level =
    options.level ??
    process.env.LOG_LEVEL ??
    (env === "test" ? "info" : "info");

  const stream =
    options.stream ??
    (env === "development" ? createReadableDevStream() : undefined);

  return {
    level,
    base: {
      module: options.module ?? "app",
    },
    redact: {
      paths: REDACT_PATHS,
      censor: "[REDACTED]",
    },
    formatters: {
      level(label) {
        return { level: label };
      },
    },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    serializers: {
      req(req: FastifyRequest) {
        return {
          method: req.method,
          url: req.url,
          hostname: req.hostname,
          remoteAddress: req.ip,
          headers: req.headers,
        };
      },
    },
    ...(stream ? { stream } : {}),
  };
}

export const FASTIFY_REQUEST_ID_OPTIONS = {
  requestIdHeader: "x-request-id",
  requestIdLogLabel: "reqId",
  genReqId(req: { headers: Record<string, string | string[] | undefined> }): string {
    const incoming = req.headers["x-request-id"];
    if (typeof incoming === "string" && incoming.trim().length > 0) {
      return incoming.trim();
    }
    if (Array.isArray(incoming) && incoming[0]?.trim()) {
      return incoming[0].trim();
    }
    return randomUUID();
  },
};

/**
 * Create a standalone Fastify/Pino logger instance (used by both the HTTP
 * server and background workers, and injectable with a custom stream in tests).
 */
export function createLogger(options: LoggerBuildOptions = {}): FastifyBaseLogger {
  const instance = Fastify({
    logger: buildLoggerOptions(options),
    ...FASTIFY_REQUEST_ID_OPTIONS,
  });
  return instance.log;
}

export const logger: FastifyBaseLogger = createLogger();

/**
 * Create a contextual child logger carrying `module` and optional correlation
 * bindings (e.g. `userId`, `ruleId`, `jobId`, `contractId`).
 */
export function createChildLogger(
  module: string,
  bindings: Record<string, unknown> = {},
): FastifyBaseLogger {
  return logger.child({ module, ...bindings });
}
