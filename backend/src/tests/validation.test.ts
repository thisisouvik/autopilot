// @ts-nocheck
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import Fastify, { FastifyInstance } from "fastify";
import { Keypair } from "@stellar/stellar-sdk";

const { mockSql, mockCheckRateLimit, mockGroqCreate } = vi.hoisted(() => ({
  mockSql: vi.fn(),
  mockCheckRateLimit: vi.fn(),
  mockGroqCreate: vi.fn(),
}));

vi.mock("../lib/db", () => ({
  getDb: () => mockSql,
}));

vi.mock("../lib/redis", () => ({
  checkRateLimit: mockCheckRateLimit,
  cacheGet: async () => null,
  cacheSet: async () => {},
  cacheDel: async () => {},
}));

vi.mock("groq-sdk", () => ({
  default: class MockGroq {
    chat = {
      completions: {
        create: mockGroqCreate,
      },
    };
  },
}));

vi.mock("../stellar/vault", () => ({
  createVaultOnChain: vi.fn(),
  getVaultBalance: vi.fn(),
  prepareWithdrawTransaction: vi.fn(),
  submitSignedWithdrawTransaction: vi.fn(),
  closeVault: vi.fn(),
}));

import rulesRoutes from "../routes/rules";
import goalsRoutes from "../routes/goals";
import vaultRoutes from "../routes/vault";
import accountRoutes from "../routes/account";
import chatRoutes from "../routes/chat";
import authRoutes from "../routes/auth";
import autopilotRoutes from "../routes/autopilot";
import transactionsRoutes from "../routes/transactions";
import {
  CHAT_MESSAGE_MAX_LENGTH,
  chatAiOutputSchema,
  chatRequestBodySchema,
  parseChatAiOutput,
} from "../schemas/chat";
import { createRuleBodySchema, updateRuleBodySchema } from "../schemas/rules";
import { createGoalBodySchema, updateGoalBodySchema } from "../schemas/goals";
import { vaultPrepareWithdrawBodySchema, vaultWithdrawBodySchema } from "../schemas/vault";
import { updateAccountBodySchema } from "../schemas/account";
import { authChallengeBodySchema, authLoginBodySchema } from "../schemas/auth";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const VALID_RULE_ID = "22222222-2222-4222-8222-222222222222";
const VALID_GOAL_ID = "33333333-3333-4333-8333-333333333333";
const VALID_PUBLIC_KEY = Keypair.random().publicKey();

describe("Zod Request & AI-Output Validation (Issue #222)", () => {
  let server: FastifyInstance;
  let sessionCookie: string;

  beforeAll(async () => {
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.JWT_SECRET = "test-jwt-secret";
    process.env.ENGINE_SECRET = "test-engine-secret";

    server = Fastify();
    await server.register(import("@fastify/jwt"), {
      secret: "test-jwt-secret",
      cookie: {
        cookieName: "session",
        signed: false,
      },
    });
    await server.register(import("@fastify/cookie"));

    server.register(authRoutes, { prefix: "/api/auth" });
    server.register(rulesRoutes, { prefix: "/api/rules" });
    server.register(goalsRoutes, { prefix: "/api/goals" });
    server.register(vaultRoutes, { prefix: "/api/vault" });
    server.register(accountRoutes, { prefix: "/api/account" });
    server.register(chatRoutes, { prefix: "/api/chat" });
    server.register(autopilotRoutes, { prefix: "/api/autopilot" });
    server.register(transactionsRoutes, { prefix: "/api/transactions" });

    await server.ready();

    sessionCookie = server.jwt.sign({ id: USER_ID, publicKey: VALID_PUBLIC_KEY });
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(() => {
    mockSql.mockReset();
    mockCheckRateLimit.mockReset();
    mockCheckRateLimit.mockResolvedValue({ allowed: true, remaining: 10 });
    mockGroqCreate.mockReset();
  });

  describe("Shared Zod Schemas — Boundary Amounts, Memos & Invalid Inputs", () => {
    it("accepts valid Stellar amounts up to 7 decimals and rejects <= 0 or excessive decimals", () => {
      // Valid 7-decimal stroop precision
      expect(
        createRuleBodySchema.safeParse({
          trigger: "on every payment received",
          action: "save",
          amount: 0.0000001,
          isPercentage: false,
        }).success,
      ).toBe(true);

      // Boundary <= 0
      for (const badAmount of [0, -1, -0.0000001, "0", "-5", Number.NaN, Infinity, "abc"]) {
        const res = createRuleBodySchema.safeParse({
          trigger: "on every payment received",
          action: "save",
          amount: badAmount,
          isPercentage: false,
        });
        expect(res.success).toBe(false);
      }

      // Excessive decimals (> 7)
      for (const tooPrecise of [1.12345678, "10.00000001", 1e-8]) {
        const res = createRuleBodySchema.safeParse({
          trigger: "on every payment received",
          action: "save",
          amount: tooPrecise,
          isPercentage: false,
        });
        expect(res.success).toBe(false);
      }

      // Percentage > 100
      expect(
        createRuleBodySchema.safeParse({
          trigger: "on every payment received",
          action: "save",
          amount: 100.01,
          isPercentage: true,
        }).success,
      ).toBe(false);
    });

    it("enforces Stellar 28-byte UTF-8 memo limit on rules", () => {
      expect(
        createRuleBodySchema.safeParse({
          trigger: "on every payment received",
          action: "save",
          amount: 10,
          memo: "a".repeat(28),
        }).success,
      ).toBe(true);

      // 29 ASCII bytes
      expect(
        createRuleBodySchema.safeParse({
          trigger: "on every payment received",
          action: "save",
          amount: 10,
          memo: "a".repeat(29),
        }).success,
      ).toBe(false);

      // 8 multi-byte emojis = 32 UTF-8 bytes (> 28 bytes despite length 8)
      expect(
        createRuleBodySchema.safeParse({
          trigger: "on every payment received",
          action: "save",
          amount: 10,
          memo: "🚀".repeat(8),
        }).success,
      ).toBe(false);
    });

    it("validates auth, goal, vault, account, and chat schemas", () => {
      expect(authChallengeBodySchema.safeParse({ publicKey: VALID_PUBLIC_KEY }).success).toBe(true);
      expect(authChallengeBodySchema.safeParse({ publicKey: "BAD_KEY" }).success).toBe(false);

      expect(
        authLoginBodySchema.safeParse({
          publicKey: VALID_PUBLIC_KEY,
          challengeId: "not-a-uuid",
          signature: "abc",
        }).success,
      ).toBe(false);

      expect(updateRuleBodySchema.safeParse({ status: "deleted" }).success).toBe(false);
      expect(createGoalBodySchema.safeParse({ name: "a".repeat(61), targetAmount: 10 }).success).toBe(false);
      expect(updateGoalBodySchema.safeParse({}).success).toBe(false);
      expect(updateGoalBodySchema.safeParse({ linkedRuleId: null }).success).toBe(true);

      expect(vaultPrepareWithdrawBodySchema.safeParse({ asset: "xlm", amount: "10.1234567" }).success).toBe(true);
      expect(vaultPrepareWithdrawBodySchema.safeParse({ asset: "btc", amount: "10" }).success).toBe(false);
      expect(vaultWithdrawBodySchema.safeParse({ signedTxXdr: "not valid base64!" }).success).toBe(false);

      expect(updateAccountBodySchema.safeParse({ dailyLimit: 0 }).success).toBe(false);
      expect(updateAccountBodySchema.safeParse({ weeklyLimit: null }).success).toBe(true);

      expect(chatRequestBodySchema.safeParse({ message: "a".repeat(CHAT_MESSAGE_MAX_LENGTH) }).success).toBe(true);
      expect(chatRequestBodySchema.safeParse({ message: "a".repeat(CHAT_MESSAGE_MAX_LENGTH + 1) }).success).toBe(false);
    });

    it("strictly validates AI rule vs advice intent schemas", () => {
      expect(
        chatAiOutputSchema.safeParse({
          kind: "rule",
          trigger: "on every USDC payment received",
          action: "save",
          amount: 10,
          isPercentage: true,
          asset: "USDC",
          description: "Save 10% of incoming USDC",
          memo: "AutoSave USDC",
        }).success,
      ).toBe(true);

      expect(
        chatAiOutputSchema.safeParse({
          kind: "advice",
          message: "You automated 25 XLM this week.",
        }).success,
      ).toBe(true);

      // Malformed AI outputs
      expect(parseChatAiOutput(null).ok).toBe(false);
      expect(parseChatAiOutput("not json at all").ok).toBe(false);
      expect(parseChatAiOutput(JSON.stringify({ trigger: "x", action: "save", amount: 5 })).ok).toBe(false);
      expect(
        parseChatAiOutput(
          JSON.stringify({
            kind: "unknown",
            message: "hello",
          }),
        ).ok,
      ).toBe(false);
      expect(
        parseChatAiOutput(
          JSON.stringify({
            kind: "rule",
            trigger: "on every payment received",
            action: "save",
            amount: -10,
            isPercentage: false,
          }),
        ).ok,
      ).toBe(false);
      expect(
        parseChatAiOutput(
          JSON.stringify({
            kind: "rule",
            trigger: "on every payment received",
            action: "save",
            amount: 150,
            isPercentage: true,
          }),
        ).ok,
      ).toBe(false);
      expect(
        parseChatAiOutput(
          JSON.stringify({
            kind: "rule",
            trigger: "on every payment received",
            action: "save",
            amount: 5,
            isPercentage: false,
            memo: "this memo is definitely longer than twenty eight bytes",
          }),
        ).ok,
      ).toBe(false);
      expect(
        parseChatAiOutput(
          JSON.stringify({
            kind: "advice",
            message: "   ",
          }),
        ).ok,
      ).toBe(false);
    });
  });

  describe("Route Validation & Consistent HTTP 400 Error Payloads", () => {
    it("POST /api/rules rejects invalid amounts, decimals, and oversized memos before touching DB", async () => {
      const invalidCases = [
        { trigger: "on every payment received", action: "save", amount: 0 },
        { trigger: "on every payment received", action: "save", amount: -5 },
        { trigger: "on every payment received", action: "save", amount: 1.12345678 },
        { trigger: "on every payment received", action: "save", amount: 150, isPercentage: true },
        { trigger: "on every payment received", action: "save", amount: 10, memo: "x".repeat(29) },
        { trigger: "on every payment received", action: "invalid_action", amount: 10 },
      ];

      for (const payload of invalidCases) {
        const res = await server.inject({
          method: "POST",
          url: "/api/rules",
          cookies: { session: sessionCookie },
          payload,
        });
        expect(res.statusCode).toBe(400);
        const body = JSON.parse(res.payload);
        expect(typeof body.error).toBe("string");
        expect(body.details).toHaveProperty("fieldErrors");
        expect(Array.isArray(body.issues)).toBe(true);
      }

      expect(mockSql).not.toHaveBeenCalled();
    });

    it("PATCH & DELETE /api/rules/:id validate params and body before touching DB", async () => {
      const badParam = await server.inject({
        method: "PATCH",
        url: "/api/rules/not-a-uuid",
        cookies: { session: sessionCookie },
        payload: { status: "paused" },
      });
      expect(badParam.statusCode).toBe(400);
      expect(JSON.parse(badParam.payload).details.fieldErrors.id).toBeDefined();

      const badStatus = await server.inject({
        method: "PATCH",
        url: `/api/rules/${VALID_RULE_ID}`,
        cookies: { session: sessionCookie },
        payload: { status: "archived" },
      });
      expect(badStatus.statusCode).toBe(400);
      expect(JSON.parse(badStatus.payload).details.fieldErrors.status).toBeDefined();

      const badDelete = await server.inject({
        method: "DELETE",
        url: "/api/rules/not-a-uuid",
        cookies: { session: sessionCookie },
      });
      expect(badDelete.statusCode).toBe(400);
      expect(mockSql).not.toHaveBeenCalled();
    });

    it("POST & PATCH /api/goals validate inputs and boundary amounts before touching DB", async () => {
      const badCreate = await server.inject({
        method: "POST",
        url: "/api/goals",
        cookies: { session: sessionCookie },
        payload: { name: "Vacation", targetAmount: -10, asset: "BTC" },
      });
      expect(badCreate.statusCode).toBe(400);
      const createBody = JSON.parse(badCreate.payload);
      expect(createBody.details.fieldErrors.targetAmount).toBeDefined();
      expect(createBody.details.fieldErrors.asset).toBeDefined();

      const excessiveDecimals = await server.inject({
        method: "POST",
        url: "/api/goals",
        cookies: { session: sessionCookie },
        payload: { name: "Precision", targetAmount: 5.12345678 },
      });
      expect(excessiveDecimals.statusCode).toBe(400);

      const badPatch = await server.inject({
        method: "PATCH",
        url: `/api/goals/${VALID_GOAL_ID}`,
        cookies: { session: sessionCookie },
        payload: { linkedRuleId: "bad-uuid", currentAmount: -1 },
      });
      expect(badPatch.statusCode).toBe(400);
      expect(JSON.parse(badPatch.payload).details.fieldErrors.linkedRuleId).toBeDefined();

      const emptyPatch = await server.inject({
        method: "PATCH",
        url: `/api/goals/${VALID_GOAL_ID}`,
        cookies: { session: sessionCookie },
        payload: {},
      });
      expect(emptyPatch.statusCode).toBe(400);
      expect(mockSql).not.toHaveBeenCalled();
    });

    it("Vault routes validate :type and withdrawal payloads before touching DB or Stellar", async () => {
      const badBalanceType = await server.inject({
        method: "GET",
        url: "/api/vault/checking/balance",
        cookies: { session: sessionCookie },
      });
      expect(badBalanceType.statusCode).toBe(400);
      expect(JSON.parse(badBalanceType.payload).error).toMatch(/Invalid vault type/);

      const badPrepare = await server.inject({
        method: "POST",
        url: "/api/vault/savings/withdraw/prepare",
        cookies: { session: sessionCookie },
        payload: { asset: "xlm", amount: "0" },
      });
      expect(badPrepare.statusCode).toBe(400);
      expect(JSON.parse(badPrepare.payload).details.fieldErrors.amount).toBeDefined();

      const badPrepareDecimals = await server.inject({
        method: "POST",
        url: "/api/vault/savings/withdraw/prepare",
        cookies: { session: sessionCookie },
        payload: { asset: "usdc", amount: "12.12345678" },
      });
      expect(badPrepareDecimals.statusCode).toBe(400);

      const missingSignature = await server.inject({
        method: "POST",
        url: "/api/vault/savings/withdraw",
        cookies: { session: sessionCookie },
        payload: {},
      });
      expect(missingSignature.statusCode).toBe(400);
      expect(JSON.parse(missingSignature.payload).requiresSignature).toBe(true);

      const malformedSignature = await server.inject({
        method: "POST",
        url: "/api/vault/savings/withdraw",
        cookies: { session: sessionCookie },
        payload: { signedTxXdr: "not-valid-base64!!!" },
      });
      expect(malformedSignature.statusCode).toBe(400);
      expect(mockSql).not.toHaveBeenCalled();
    });

    it("PATCH /api/account validates limits and rejects NaN, <= 0, and > 7 decimals", async () => {
      for (const payload of [
        {},
        { dailyLimit: 0 },
        { dailyLimit: -25 },
        { dailyLimit: "not-a-number" },
        { weeklyLimit: 10.12345678 },
        { plan: "enterprise" },
      ]) {
        const res = await server.inject({
          method: "PATCH",
          url: "/api/account",
          cookies: { session: sessionCookie },
          payload,
        });
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.payload).details).toBeDefined();
      }
      expect(mockSql).not.toHaveBeenCalled();
    });

    it("POST /api/autopilot/monitor and GET /api/transactions validate inputs before touching DB", async () => {
      const badMonitor = await server.inject({
        method: "POST",
        url: "/api/autopilot/monitor",
        headers: { "x-engine-secret": "test-engine-secret" },
        payload: { userId: "not-a-uuid" },
      });
      expect(badMonitor.statusCode).toBe(400);

      const badTxQuery = await server.inject({
        method: "GET",
        url: "/api/transactions?asset=DOGE&type=steal",
        cookies: { session: sessionCookie },
      });
      expect(badTxQuery.statusCode).toBe(400);
      expect(mockSql).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/chat — Input Bounds & Malformed AI Responses", () => {
    it("rejects empty and oversized chat messages with 400 before calling Groq", async () => {
      const emptyRes = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "   " },
      });
      expect(emptyRes.statusCode).toBe(400);

      const tooLongRes = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "a".repeat(CHAT_MESSAGE_MAX_LENGTH + 1) },
      });
      expect(tooLongRes.statusCode).toBe(400);
      expect(JSON.parse(tooLongRes.payload).details.fieldErrors.message).toBeDefined();
      expect(mockGroqCreate).not.toHaveBeenCalled();
    });

    it("returns normalized rule on valid AI rule intent and message on valid AI advice intent", async () => {
      mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      mockGroqCreate.mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                kind: "rule",
                trigger: "on every payment received",
                action: "save",
                amount: 10,
                isPercentage: true,
                asset: "USDC",
                description: "Save 10% of incoming USDC",
                memo: "Save USDC",
              }),
            },
          },
        ],
      });

      const ruleRes = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "Save 10% of my USDC payments" },
      });
      expect(ruleRes.statusCode).toBe(200);
      const ruleBody = JSON.parse(ruleRes.payload);
      expect(ruleBody.rule.asset).toBe("USDC");
      expect(ruleBody.rule.trigger).toBe("on every USDC payment received");
      expect(ruleBody.rule.kind).toBeUndefined();

      mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      mockGroqCreate.mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                kind: "advice",
                message: "You have no automated transactions yet. Create a save rule to get started.",
              }),
            },
          },
        ],
      });

      const adviceRes = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "How am I doing on savings?" },
      });
      expect(adviceRes.statusCode).toBe(200);
      expect(JSON.parse(adviceRes.payload)).toEqual({
        message: "You have no automated transactions yet. Create a save rule to get started.",
      });
    });

    it("fails gracefully with clear user-facing prompts on malformed AI responses", async () => {
      // Non-JSON response
      mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      mockGroqCreate.mockResolvedValueOnce({
        choices: [{ message: { content: "Sorry, here is plain text instead of JSON" } }],
      });

      const nonJsonRes = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "Save 10 XLM weekly" },
      });
      expect(nonJsonRes.statusCode).toBe(502);
      expect(JSON.parse(nonJsonRes.payload).error).toMatch(/rephrasing/i);

      // Schema-invalid AI JSON (negative amount + oversized memo)
      mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      mockGroqCreate.mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                kind: "rule",
                trigger: "on every payment received",
                action: "save",
                amount: -25,
                isPercentage: false,
                memo: "this-memo-exceeds-twenty-eight-bytes",
              }),
            },
          },
        ],
      });

      const invalidSchemaRes = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "Save -25 XLM" },
      });
      expect(invalidSchemaRes.statusCode).toBe(422);
      const invalidBody = JSON.parse(invalidSchemaRes.payload);
      expect(invalidBody.error).toMatch(/rephrase/i);
      expect(invalidBody.details.fieldErrors.amount).toBeDefined();
      expect(invalidBody.details.fieldErrors.memo).toBeDefined();

      // Empty AI response
      mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      mockGroqCreate.mockResolvedValueOnce({
        choices: [{ message: { content: "" } }],
      });

      const emptyAiRes = await server.inject({
        method: "POST",
        url: "/api/chat",
        cookies: { session: sessionCookie },
        payload: { message: "Invest 5% of payments" },
      });
      expect(emptyAiRes.statusCode).toBe(502);
      expect(JSON.parse(emptyAiRes.payload).error).toMatch(/try sending your request again/i);
    });
  });
});
