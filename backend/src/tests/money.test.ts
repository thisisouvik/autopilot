// @ts-nocheck
import { describe, it, expect, beforeEach, vi } from "vitest";

const { mockSql, mockExecuteRuleTransaction, mockClaimPayment, mockRedisStore } = vi.hoisted(() => ({
  mockSql: vi.fn(),
  mockExecuteRuleTransaction: vi.fn(),
  mockClaimPayment: vi.fn(),
  mockRedisStore: new Map<string, number>(),
}));

const mockRedis = {
  get: vi.fn(async (key: string) => mockRedisStore.get(key) ?? null),
  incrby: vi.fn(async (key: string, delta: number) => {
    const next = (mockRedisStore.get(key) ?? 0) + delta;
    mockRedisStore.set(key, next);
    return next;
  }),
  decrby: vi.fn(async (key: string, delta: number) => {
    const next = (mockRedisStore.get(key) ?? 0) - delta;
    mockRedisStore.set(key, next);
    return next;
  }),
  expire: vi.fn(async () => 1),
  pipeline: () => ({
    incrby: (key: string, delta: number) => {
      const next = (mockRedisStore.get(key) ?? 0) + delta;
      mockRedisStore.set(key, next);
      return {
        expire: () => ({
          exec: async () => [next, 1],
        }),
      };
    },
  }),
};

vi.mock("bullmq", () => ({
  Worker: vi.fn(),
  Job: vi.fn(),
  Queue: vi.fn(),
}));

vi.mock("../lib/db", () => ({
  getDb: () => mockSql,
}));

vi.mock("../lib/redis", () => ({
  getRedis: () => mockRedis,
}));

vi.mock("../lib/engine", () => ({
  claimPayment: mockClaimPayment,
  executeRuleTransaction: mockExecuteRuleTransaction,
}));

import {
  EVM_DECIMALS,
  SOLANA_DECIMALS,
  STELLAR_DECIMALS,
  USDC_EVM_DECIMALS,
  formatDisplayUnits,
  fromBaseUnits,
  parseToBaseUnits,
  percentageOf,
  toBaseUnits,
} from "../lib/money";
import {
  checkSpendingLimit,
  getCurrentSpend,
  getCurrentSpendBaseUnits,
} from "../engine/limitGuard";
import { processPaymentDirect } from "../engine/processor";

describe("Fixed-Point BigInt Money Utility (Issue #223)", () => {
  describe("Multi-chain decimal precision (6, 7, 9, 18 decimals)", () => {
    it("converts 6-decimal USDC EVM amounts without float drift", () => {
      expect(toBaseUnits("1.234567", USDC_EVM_DECIMALS)).toBe(1_234_567n);
      expect(fromBaseUnits(1_234_567n, USDC_EVM_DECIMALS)).toBe("1.234567");
      expect(() => toBaseUnits("1.2345678", USDC_EVM_DECIMALS)).toThrow(RangeError);
    });

    it("converts 7-decimal Stellar amounts including 1-stroop dust (0.0000001)", () => {
      expect(toBaseUnits("0.0000001", STELLAR_DECIMALS)).toBe(1n);
      expect(fromBaseUnits(1n, STELLAR_DECIMALS)).toBe("0.0000001");
      expect(toBaseUnits("1e-7", STELLAR_DECIMALS)).toBe(1n);
      expect(toBaseUnits("0.1", STELLAR_DECIMALS) + toBaseUnits("0.2", STELLAR_DECIMALS)).toBe(
        toBaseUnits("0.3", STELLAR_DECIMALS),
      );
      expect(fromBaseUnits(toBaseUnits("19.99", STELLAR_DECIMALS), STELLAR_DECIMALS)).toBe("19.9900000");
      expect(() => toBaseUnits("0.00000001", STELLAR_DECIMALS)).toThrow(RangeError);
      // Redundant trailing zeros do not fail precision check
      expect(toBaseUnits("1.50000000", STELLAR_DECIMALS)).toBe(15_000_000n);
    });

    it("converts 9-decimal Solana lamports accurately", () => {
      expect(toBaseUnits("0.000000001", SOLANA_DECIMALS)).toBe(1n);
      expect(toBaseUnits("1234567.890123456", SOLANA_DECIMALS)).toBe(1_234_567_890_123_456n);
      expect(fromBaseUnits(1_234_567_890_123_456n, SOLANA_DECIMALS)).toBe("1234567.890123456");
    });

    it("converts 18-decimal EVM wei values far beyond Number.MAX_SAFE_INTEGER", () => {
      const oneWei = toBaseUnits("0.000000000000000001", EVM_DECIMALS);
      expect(oneWei).toBe(1n);

      const largeSupply = "1000000000.123456789012345678";
      const wei = toBaseUnits(largeSupply, EVM_DECIMALS);
      expect(wei).toBe(1_000_000_000_123_456_789_012_345_678n);
      expect(wei > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
      expect(fromBaseUnits(wei, EVM_DECIMALS)).toBe(largeSupply);
    });

    it("handles Stellar max supply and int64 boundary values", () => {
      // Stellar total supply ~100B XLM (1e18 stroops > Number.MAX_SAFE_INTEGER)
      const maxXlm = "100000000000.0000000";
      const maxStroops = toBaseUnits(maxXlm, STELLAR_DECIMALS);
      expect(maxStroops).toBe(1_000_000_000_000_000_000n);
      expect(fromBaseUnits(maxStroops, STELLAR_DECIMALS)).toBe(maxXlm);

      // Stellar max int64 asset units (922,337,203,685.4775807)
      const int64MaxDecimal = "922337203685.4775807";
      const int64MaxStroops = toBaseUnits(int64MaxDecimal, STELLAR_DECIMALS);
      expect(int64MaxStroops).toBe(9_223_372_036_854_775_807n);
      expect(fromBaseUnits(int64MaxStroops, STELLAR_DECIMALS)).toBe(int64MaxDecimal);
    });
  });

  describe("percentageOf exact BigInt splitting", () => {
    it("computes repeating decimals like 33.33% without float rounding error", () => {
      const hundredXlm = toBaseUnits("100", STELLAR_DECIMALS);
      const split = percentageOf(hundredXlm, "33.33");
      expect(split).toBe(333_300_000n);
      expect(fromBaseUnits(split, STELLAR_DECIMALS)).toBe("33.3300000");

      const oneXlm = toBaseUnits("1", STELLAR_DECIMALS);
      const oneThird = percentageOf(oneXlm, "33.33");
      expect(oneThird).toBe(3_333_000n);
      expect(fromBaseUnits(oneThird, STELLAR_DECIMALS)).toBe("0.3333000");

      // 33.33% + 33.33% + 33.34% of 100.0000001 XLM never exceeds the source payment
      const oddAmount = toBaseUnits("100.0000001", STELLAR_DECIMALS);
      const p1 = percentageOf(oddAmount, "33.33");
      const p2 = percentageOf(oddAmount, "33.33");
      const p3 = percentageOf(oddAmount, "33.34");
      expect(p1 + p2 + p3 <= oddAmount).toBe(true);
    });

    it("never overshoots dust amounts (0.0000001)", () => {
      const oneStroop = toBaseUnits("0.0000001", STELLAR_DECIMALS);
      expect(percentageOf(oneStroop, "50")).toBe(0n);
      expect(percentageOf(oneStroop, "100")).toBe(1n);

      const tenStroops = toBaseUnits("0.0000010", STELLAR_DECIMALS);
      expect(percentageOf(tenStroops, "33.33")).toBe(3n);
    });

    it("splits 18-decimal EVM balances accurately without precision loss", () => {
      const eth = toBaseUnits("1000000.000000000000000000", EVM_DECIMALS);
      const slice = percentageOf(eth, "33.33");
      expect(fromBaseUnits(slice, EVM_DECIMALS)).toBe("333300.000000000000000000");
    });

    it("rejects out-of-range percentages", () => {
      expect(() => percentageOf(1000n, "-1")).toThrow(RangeError);
      expect(() => percentageOf(1000n, "100.01")).toThrow(RangeError);
      expect(() => percentageOf(1000n, "abc")).toThrow();
    });

    it("formats display units and parses mixed inputs cleanly", () => {
      expect(formatDisplayUnits(500_000_000n, STELLAR_DECIMALS)).toBe("50");
      expect(formatDisplayUnits(1n, STELLAR_DECIMALS)).toBe("0.0000001");
      expect(parseToBaseUnits(0.0000001, STELLAR_DECIMALS)).toBe(1n);
      expect(parseToBaseUnits("10.5", STELLAR_DECIMALS)).toBe(105_000_000n);
      expect(parseToBaseUnits(42n, STELLAR_DECIMALS)).toBe(42n);
    });
  });

  describe("limitGuard & processor exact BigInt integration", () => {
    beforeEach(() => {
      mockSql.mockReset();
      mockExecuteRuleTransaction.mockReset();
      mockClaimPayment.mockReset();
      mockRedisStore.clear();
      vi.clearAllMocks();
    });

    it("allows 0.1 + 0.2 XLM against a 0.3 XLM daily limit (immune to IEEE-754 0.30000000000000004)", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";

      const first = await checkSpendingLimit(userId, "0.1", "0.3", null);
      expect(first.allowed).toBe(true);

      const second = await checkSpendingLimit(userId, "0.2", "0.3", null);
      expect(second.allowed).toBe(true);

      const spend = await getCurrentSpendBaseUnits(userId);
      expect(spend.dailySpendStroops).toBe(3_000_000n);
      expect((await getCurrentSpend(userId)).dailySpendXLM).toBe(0.3);

      // 1 additional stroop exceeds the 0.3 XLM cap
      const dustOver = await checkSpendingLimit(userId, 1n, "0.3", null);
      expect(dustOver.allowed).toBe(false);
      expect(dustOver.reason).toContain("Daily limit of 0.3 XLM reached");
    });

    it("processor.ts executes 33.33% split and 1-stroop dust using exact BigInt stroop math", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      mockClaimPayment.mockResolvedValue(true);
      mockExecuteRuleTransaction.mockResolvedValue("tx-hash-exact");

      mockSql
        // 1. User row
        .mockResolvedValueOnce([{ id: userId, dailyLimit: "100", weeklyLimit: "500" }])
        // 2. Active rules (33.33% of 100.0000000 XLM + 0.0000001 flat dust)
        .mockResolvedValueOnce([
          {
            id: "22222222-2222-4222-8222-222222222222",
            trigger: "on every payment received",
            action: "save",
            amount: "33.33",
            isPercentage: true,
            memo: "Split33",
          },
          {
            id: "33333333-3333-4333-8333-333333333333",
            trigger: "on every payment received",
            action: "invest",
            amount: "0.0000001",
            isPercentage: false,
            memo: "Dust",
          },
        ])
        // 3. Vaults
        .mockResolvedValueOnce([
          { type: "savings", publicKey: "CASAVINGS111" },
          { type: "investment", publicKey: "CAINVEST111" },
        ])
        // 4-7. Insert tx + update goal for rule 1 and rule 2
        .mockResolvedValue([]);

      const result = await processPaymentDirect({
        userId,
        publicKey: "GBUSERKEY",
        paymentHorizonId: "horizon-pay-1",
        amount: "100.0000000",
        asset: "XLM",
        from: "GBSENDER",
        createdAt: new Date().toISOString(),
      });

      expect(result.processed).toBe(2);
      expect(mockExecuteRuleTransaction).toHaveBeenNthCalledWith(
        1,
        "CASAVINGS111",
        "33.3300000",
        "Split33",
        "XLM",
      );
      expect(mockExecuteRuleTransaction).toHaveBeenNthCalledWith(
        2,
        "CAINVEST111",
        "0.0000001",
        "Dust",
        "XLM",
      );

      const spend = await getCurrentSpendBaseUnits(userId);
      expect(spend.dailySpendStroops).toBe(333_300_001n);
    });
  });
});
