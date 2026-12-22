// @ts-nocheck
import { PassThrough } from "node:stream";
import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import {
  buildLoggerOptions,
  createLogger,
  FASTIFY_REQUEST_ID_OPTIONS,
  REDACT_PATHS,
} from "../lib/logger";

function createLogCapture() {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on("data", (chunk) => {
    chunks.push(chunk.toString("utf8"));
  });

  const parseEntries = (): Array<Record<string, any>> => {
    const raw = chunks.join("");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  return { stream, parseEntries };
}

describe("Structured Pino Logger & Redaction (Issue #225)", () => {
  it("configures strict redact paths for headers, secrets, and signed XDR", () => {
    expect(REDACT_PATHS).toContain("req.headers.cookie");
    expect(REDACT_PATHS).toContain("req.headers.authorization");
    expect(REDACT_PATHS).toContain('req.headers["x-engine-secret"]');
    expect(REDACT_PATHS).toContain("encryptedSecret");
    expect(REDACT_PATHS).toContain("secretKey");
    expect(REDACT_PATHS).toContain("signedTxXdr");

    const prodOpts = buildLoggerOptions({ env: "production" });
    expect(prodOpts.redact).toEqual({
      paths: REDACT_PATHS,
      censor: "[REDACTED]",
    });
  });

  it("emits structured JSON with level, time, module, and child job context", () => {
    const { stream, parseEntries } = createLogCapture();
    const rootLogger = createLogger({ env: "production", stream });
    const workerLogger = rootLogger.child({
      module: "processor",
      userId: "11111111-1111-4111-8111-111111111111",
      ruleId: "22222222-2222-4222-8222-222222222222",
      jobId: "job-42",
    });

    workerLogger.info({ amount: "10.0000000", asset: "XLM" }, "Rule executed");
    workerLogger.warn({ reason: "limit_exceeded" }, "Rule blocked");

    const entries = parseEntries();
    expect(entries).toHaveLength(2);

    expect(entries[0]).toMatchObject({
      level: "info",
      module: "processor",
      userId: "11111111-1111-4111-8111-111111111111",
      ruleId: "22222222-2222-4222-8222-222222222222",
      jobId: "job-42",
      amount: "10.0000000",
      asset: "XLM",
      msg: "Rule executed",
    });
    expect(typeof entries[0].time).toBe("string");
    expect(Number.isNaN(Date.parse(entries[0].time))).toBe(false);
    expect(entries[1].level).toBe("warn");
  });

  it("masks cookies, JWTs, engine secrets, encryptedSecret, secretKey, and signedTxXdr as [REDACTED]", () => {
    const { stream, parseEntries } = createLogCapture();
    const log = createLogger({ env: "production", stream });

    const sensitiveCookie = "session=eyJhbGciOiJIUzI1NiJ9.secret-jwt-payload.sig";
    const sensitiveAuth = "Bearer eyJhbGciOiJIUzI1NiJ9.bearer-jwt.sig";
    const sensitiveEngineSecret = "super-secret-engine-key-123";
    const sensitiveEncryptedSecret = "aes256gcm:iv:ciphertext:tag";
    const sensitiveStellarSecret = "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const sensitiveSignedXdr = "AAAAAgAAAAD...signed-xdr-blob...";

    log.info(
      {
        req: {
          headers: {
            cookie: sensitiveCookie,
            authorization: sensitiveAuth,
            "x-engine-secret": sensitiveEngineSecret,
            "user-agent": "vitest",
          },
        },
        encryptedSecret: sensitiveEncryptedSecret,
        secretKey: sensitiveStellarSecret,
        signedTxXdr: sensitiveSignedXdr,
        vault: {
          encryptedSecret: sensitiveEncryptedSecret,
          secretKey: sensitiveStellarSecret,
        },
        payload: {
          signedTxXdr: sensitiveSignedXdr,
        },
      },
      "Sensitive payload test",
    );

    const entries = parseEntries();
    expect(entries).toHaveLength(1);
    const serialized = JSON.stringify(entries[0]);

    expect(serialized).not.toContain(sensitiveCookie);
    expect(serialized).not.toContain(sensitiveAuth);
    expect(serialized).not.toContain(sensitiveEngineSecret);
    expect(serialized).not.toContain(sensitiveEncryptedSecret);
    expect(serialized).not.toContain(sensitiveStellarSecret);
    expect(serialized).not.toContain(sensitiveSignedXdr);

    expect(entries[0].req.headers.cookie).toBe("[REDACTED]");
    expect(entries[0].req.headers.authorization).toBe("[REDACTED]");
    expect(entries[0].req.headers["x-engine-secret"]).toBe("[REDACTED]");
    expect(entries[0].req.headers["user-agent"]).toBe("vitest");
    expect(entries[0].encryptedSecret).toBe("[REDACTED]");
    expect(entries[0].secretKey).toBe("[REDACTED]");
    expect(entries[0].signedTxXdr).toBe("[REDACTED]");
    expect(entries[0].vault.encryptedSecret).toBe("[REDACTED]");
    expect(entries[0].vault.secretKey).toBe("[REDACTED]");
    expect(entries[0].payload.signedTxXdr).toBe("[REDACTED]");
  });

  it("correlates Fastify HTTP requests with reqId and redacts request headers in server logs", async () => {
    const { stream, parseEntries } = createLogCapture();
    const serverLogger = createLogger({ env: "production", stream, module: "api" });

    const server = Fastify({
      loggerInstance: serverLogger,
      ...FASTIFY_REQUEST_ID_OPTIONS,
    });

    server.get("/ping", async (request) => {
      request.log.info({ module: "routes:health" }, "Health ping");
      return { ok: true };
    });

    await server.ready();

    const response = await server.inject({
      method: "GET",
      url: "/ping",
      headers: {
        "x-request-id": "req-corr-999",
        cookie: "session=secret-session-jwt",
        authorization: "Bearer secret-bearer-jwt",
        "x-engine-secret": "secret-engine-token",
      },
    });

    expect(response.statusCode).toBe(200);
    await server.close();

    const entries = parseEntries();
    expect(entries.length).toBeGreaterThanOrEqual(2);

    const routeLog = entries.find((e) => e.msg === "Health ping");
    expect(routeLog).toBeDefined();
    expect(routeLog?.reqId).toBe("req-corr-999");
    expect(routeLog?.module).toBe("routes:health");
    expect(routeLog?.level).toBe("info");

    const serializedAll = entries.map((e) => JSON.stringify(e)).join("\n");
    expect(serializedAll).not.toContain("secret-session-jwt");
    expect(serializedAll).not.toContain("secret-bearer-jwt");
    expect(serializedAll).not.toContain("secret-engine-token");
  });
});
