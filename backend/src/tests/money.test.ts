import { describe, it, expect } from "vitest";
import {
  STELLAR_DECIMALS,
  toBaseUnits,
  fromBaseUnits,
  percentageOf,
  calculateRuleExecutionBaseUnits,
  parseOptionalBaseUnits,
  validatePositiveAmount,
} from "../lib/money";

describe("BigInt Fixed-Point Money Utility (Issue #223)", () => {
  describe("toBaseUnits / fromBaseUnits across 6, 7, 9, and 18 decimal precisions", () => {
    it("converts Stellar 7-decimal stroops accurately including IEEE-754 trap values", () => {
      expect(toBaseUnits("19.99", STELLAR_DECIMALS)).toBe(199_900_000n);
      expect(fromBaseUnits(199_900_000n, STELLAR_DECIMALS)).toBe("19.9900000");

      // Classic IEEE-754 float trap: 0.1 + 0.2 !== 0.3 in JS Number
      const a = toBaseUnits("0.1", STELLAR_DECIMALS);
      const b = toBaseUnits("0.2", STELLAR_DECIMALS);
      const c = toBaseUnits("0.3", STELLAR_DECIMALS);
      expect(a + b).toBe(c);
      expect(fromBaseUnits(a + b, STELLAR_DECIMALS)).toBe("0.3000000");

      // 0.29 * 100 in IEEE-754 is 28.999999999999996
      expect(toBaseUnits("0.29", STELLAR_DECIMALS)).toBe(2_900_000n);
      expect(toBaseUnits("1.005", STELLAR_DECIMALS)).toBe(10_050_000n);
    });

    it("handles dust amounts without scientific-notation or rounding corruption", () => {
      // 1 stroop (7 decimals)
      expect(toBaseUnits("0.0000001", 7)).toBe(1n);
      expect(toBaseUnits(0.0000001, 7)).toBe(1n); // JS String(0.0000001) === "1e-7"
      expect(toBaseUnits("1e-7", 7)).toBe(1n);
      expect(fromBaseUnits(1n, 7)).toBe("0.0000001");

      // 1 base unit across 6 (USDC), 9 (Solana lamports), 18 (EVM wei)
      expect(toBaseUnits("0.000001", 6)).toBe(1n);
      expect(fromBaseUnits(1n, 6)).toBe("0.000001");

      expect(toBaseUnits("0.000000001", 9)).toBe(1n);
      expect(fromBaseUnits(1n, 9)).toBe("0.000000001");

      expect(toBaseUnits("0.000000000000000001", 18)).toBe(1n);
      expect(toBaseUnits("1e-18", 18)).toBe(1n);
      expect(fromBaseUnits(1n, 18)).toBe("0.000000000000000001");
    });

    it("handles max supply and > Number.MAX_SAFE_INTEGER values cleanly", () => {
      // Stellar ~50 billion XLM (7 decimals) — exceeds Number.MAX_SAFE_INTEGER (9e15)
      const xlmMaxSupply = "50000000000.0000000";
      const xlmStroops = toBaseUnits(xlmMaxSupply, 7);
      expect(xlmStroops).toBe(500_000_000_000_000_000n);
      expect(fromBaseUnits(xlmStroops, 7)).toBe(xlmMaxSupply);

      // USDC 6 decimals: 100 billion USDC
      const usdcLarge = "100000000000.123456";
      expect(fromBaseUnits(toBaseUnits(usdcLarge, 6), 6)).toBe(usdcLarge);

      // Solana 9 decimals: 1 billion SOL + 1 lamport
      const solLarge = "1000000000.000000001";
      const solLamports = toBaseUnits(solLarge, 9);
      expect(solLamports).toBe(1_000_000_000_000_000_001n);
      expect(fromBaseUnits(solLamports, 9)).toBe(solLarge);

      // EVM 18 decimals: 100 billion tokens + 1 wei (far beyond Number.MAX_SAFE_INTEGER)
      const evmLarge = "100000000000.000000000000000001";
      const evmWei = toBaseUnits(evmLarge, 18);
      expect(evmWei).toBe(100_000_000_000_000_000_000_000_000_001n);
      expect(fromBaseUnits(evmWei, 18)).toBe(evmLarge);

      // uint256 max round-trip in 18 decimals
      const uint256Max = (1n << 256n) - 1n;
      const formatted = fromBaseUnits(uint256Max, 18);
      expect(toBaseUnits(formatted, 18)).toBe(uint256Max);
    });

    it("supports truncation and half-up rounding when input has excess decimals", () => {
      expect(toBaseUnits("1.00000009", 7, "trunc")).toBe(10_000_000n);
      expect(toBaseUnits("1.00000005", 7, "half-up")).toBe(10_000_001n);
      expect(toBaseUnits("1.00000004", 7, "half-up")).toBe(10_000_000n);
    });

    it("supports trimTrailingZeros formatting option and zero decimals", () => {
      expect(fromBaseUnits(500_000_000n, 7, { trimTrailingZeros: true })).toBe("50");
      expect(fromBaseUnits(12_500_000n, 7, { trimTrailingZeros: true })).toBe("1.25");
      expect(fromBaseUnits(1n, 7, { trimTrailingZeros: true })).toBe("0.0000001");
      expect(fromBaseUnits(0n, 7, { trimTrailingZeros: true })).toBe("0");
      expect(fromBaseUnits(42n, 0)).toBe("42");
      expect(fromBaseUnits(-1n, 7)).toBe("-0.0000001");
    });

    it("rejects malformed, empty, or non-finite inputs", () => {
      expect(() => toBaseUnits("", 7)).toThrow();
      expect(() => toBaseUnits("abc", 7)).toThrow();
      expect(() => toBaseUnits("12.3.4", 7)).toThrow();
      expect(() => toBaseUnits(Number.NaN, 7)).toThrow();
      expect(() => toBaseUnits(Number.POSITIVE_INFINITY, 7)).toThrow();
      expect(() => toBaseUnits("10", -1)).toThrow();
      expect(() => toBaseUnits("10", 1.5)).toThrow();
    });
  });

  describe("percentageOf", () => {
    it("computes repeating decimals (33.33%, 33.3333333%) deterministically without overdraw", () => {
      // 33.33% of 100 XLM = exact 33.3300000 XLM
      const hundredXlm = toBaseUnits("100", 7);
      expect(percentageOf(hundredXlm, "33.33")).toBe(333_300_000n);
      expect(fromBaseUnits(percentageOf(hundredXlm, "33.33"), 7)).toBe("33.3300000");

      // Three 33.33% splits of 100 stroops = 33 + 33 + 33 = 99 <= 100 (never exceeds source)
      const part = percentageOf(100n, "33.33");
      expect(part).toBe(33n);
      expect(part * 3n <= 100n).toBe(true);

      // 33.3333333% of 1 XLM (10_000_000 stroops)
      expect(percentageOf(10_000_000n, "33.3333333")).toBe(3_333_333n);
      expect(fromBaseUnits(percentageOf(10_000_000n, "33.3333333"), 7)).toBe("0.3333333");

      // 33.33% of 1 stroop dust -> 0n (trunc)
      expect(percentageOf(1n, "33.33")).toBe(0n);

      // 100% of 1 stroop dust -> 1n
      expect(percentageOf(1n, "100")).toBe(1n);
    });

    it("computes exact percentages on 18-decimal EVM values exceeding MAX_SAFE_INTEGER", () => {
      const oneEth = toBaseUnits("1", 18); // 10^18 wei
      const split = percentageOf(oneEth, "33.33");
      expect(split).toBe(333_300_000_000_000_000n);
      expect(fromBaseUnits(split, 18)).toBe("0.333300000000000000");

      const largeSupply = toBaseUnits("100000000000", 18);
      expect(percentageOf(largeSupply, "0.01")).toBe(toBaseUnits("10000000", 18));
    });

    it("supports half-up rounding when requested and rejects negative percentages", () => {
      // 50% of 1 stroop: trunc = 0n, half-up = 1n
      expect(percentageOf(1n, "50", "trunc")).toBe(0n);
      expect(percentageOf(1n, "50", "half-up")).toBe(1n);
      expect(() => percentageOf(100n, "-5")).toThrow();
    });
  });

  describe("calculateRuleExecutionBaseUnits & helpers", () => {
    it("dispatches flat vs percentage rules accurately", () => {
      const payment = toBaseUnits("250.5", 7);
      expect(calculateRuleExecutionBaseUnits(payment, "10", true, 7)).toBe(250_500_000n);
      expect(calculateRuleExecutionBaseUnits(payment, "19.99", false, 7)).toBe(199_900_000n);
    });

    it("handles optional base-unit parsing", () => {
      expect(parseOptionalBaseUnits(null, 7)).toBeNull();
      expect(parseOptionalBaseUnits(undefined, 7)).toBeNull();
      expect(parseOptionalBaseUnits("   ", 7)).toBeNull();
      expect(parseOptionalBaseUnits("50.25", 7)).toBe(502_500_000n);
      expect(parseOptionalBaseUnits(500n, 7)).toBe(500n);
    });

    it("validates positive amounts and percentage ceilings", () => {
      expect(validatePositiveAmount("33.33", { isPercentage: true })).toEqual({
        ok: true,
        normalized: "33.33",
      });
      expect(validatePositiveAmount("100.01", { isPercentage: true }).ok).toBe(false);
      expect(validatePositiveAmount("0", { isPercentage: false }).ok).toBe(false);
      expect(validatePositiveAmount("-5", { isPercentage: false }).ok).toBe(false);
      expect(validatePositiveAmount("0.0000001", { isPercentage: false })).toEqual({
        ok: true,
        normalized: "0.0000001",
      });
    });
  });
});
