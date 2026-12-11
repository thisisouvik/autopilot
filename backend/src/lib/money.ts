/**
 * Deterministic Fixed-Point Base-Unit Money Arithmetic (Pure BigInt)
 *
 * Eliminates IEEE-754 floating-point drift across payment splitting,
 * spending-limit enforcement, and multi-chain token scaling:
 *   - USDC (EVM / Solana): 6 decimals
 *   - Stellar (XLM / USDC stroops): 7 decimals
 *   - Solana (SOL lamports): 9 decimals
 *   - EVM (ETH / ERC-20 wei): 18 decimals
 *
 * No JavaScript `Number` multiplication or division is performed on monetary
 * values anywhere in this module.
 */

export const STELLAR_DECIMALS = 7;

export type DecimalInput = string | number;
export type RoundingMode = "trunc" | "half-up";

const SCIENTIFIC_RE = /^([+-]?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/;
const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d*))?$|^([+-]?)\.(\d+)$/;

function assertValidDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new RangeError(`Invalid decimals: ${decimals}. Expected integer in [0, 77].`);
  }
}

function pow10(exp: number): bigint {
  return 10n ** BigInt(exp);
}

/**
 * Normalize a decimal string or finite JS number into exact sign, integer
 * digits, and fractional digits without floating-point arithmetic.
 */
function parseDecimalParts(input: DecimalInput): {
  negative: boolean;
  intPart: string;
  fracPart: string;
} {
  let raw: string;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      throw new RangeError(`Invalid decimal value: ${input}`);
    }
    // Preserve exact decimal text; handles JS scientific strings like 1e-7.
    raw = Object.is(input, -0) ? "0" : String(input);
  } else if (typeof input === "string") {
    raw = input.trim();
  } else {
    throw new TypeError(`Expected string or number decimal input, got ${typeof input}`);
  }

  if (raw.length === 0) {
    throw new RangeError("Decimal value must not be empty");
  }

  const sciMatch = SCIENTIFIC_RE.exec(raw);
  if (sciMatch) {
    const sign = sciMatch[1];
    const intDigits = sciMatch[2];
    const fracDigits = sciMatch[3] ?? "";
    const exp = Number.parseInt(sciMatch[4], 10);
    if (!Number.isSafeInteger(exp) || Math.abs(exp) > 1000) {
      throw new RangeError(`Exponent out of supported range: ${raw}`);
    }

    const digits = intDigits + fracDigits;
    const decimalPos = intDigits.length + exp;

    let intPart: string;
    let fracPart: string;
    if (decimalPos <= 0) {
      intPart = "0";
      fracPart = "0".repeat(-decimalPos) + digits;
    } else if (decimalPos >= digits.length) {
      intPart = digits + "0".repeat(decimalPos - digits.length);
      fracPart = "";
    } else {
      intPart = digits.slice(0, decimalPos);
      fracPart = digits.slice(decimalPos);
    }

    intPart = intPart.replace(/^0+(?=\d)/, "");
    const allZero = /^0*$/.test(intPart) && /^0*$/.test(fracPart);
    return { negative: sign === "-" && !allZero, intPart, fracPart };
  }

  const decMatch = DECIMAL_RE.exec(raw);
  if (!decMatch) {
    throw new RangeError(`Invalid decimal string: "${raw}"`);
  }

  const sign = decMatch[1] ?? decMatch[4] ?? "";
  let intPart = decMatch[2] ?? "0";
  const fracPart = decMatch[3] ?? decMatch[5] ?? "";
  intPart = intPart.replace(/^0+(?=\d)/, "");

  const allZero = /^0*$/.test(intPart) && /^0*$/.test(fracPart);
  return { negative: sign === "-" && !allZero, intPart, fracPart };
}

/**
 * Convert a human-readable decimal amount string (e.g. "12.3456789") into
 * exact integer base units (e.g. 123456789n for decimals=7).
 *
 * Extra fractional digits beyond `decimals` are truncated toward zero by
 * default (or rounded half-up if `rounding === "half-up"`).
 */
export function toBaseUnits(
  decimalStr: DecimalInput,
  decimals: number = STELLAR_DECIMALS,
  rounding: RoundingMode = "trunc"
): bigint {
  assertValidDecimals(decimals);
  const { negative, intPart, fracPart } = parseDecimalParts(decimalStr);

  const paddedFrac = fracPart.slice(0, decimals).padEnd(decimals, "0");
  const remainder = fracPart.slice(decimals);

  let units = BigInt(intPart + paddedFrac);

  if (rounding === "half-up" && remainder.length > 0) {
    const firstDropped = remainder.charCodeAt(0) - 48;
    if (firstDropped >= 5) {
      units += 1n;
    }
  }

  return negative && units > 0n ? -units : units;
}

/**
 * Format exact integer base units into a fixed-point decimal string with
 * exactly `decimals` fractional digits (unless `trimTrailingZeros` is set).
 */
export function fromBaseUnits(
  baseUnits: bigint,
  decimals: number = STELLAR_DECIMALS,
  options?: { trimTrailingZeros?: boolean }
): string {
  assertValidDecimals(decimals);
  if (typeof baseUnits !== "bigint") {
    throw new TypeError(`Expected bigint baseUnits, got ${typeof baseUnits}`);
  }

  const negative = baseUnits < 0n;
  const abs = negative ? -baseUnits : baseUnits;

  if (decimals === 0) {
    return `${negative ? "-" : ""}${abs.toString()}`;
  }

  const scale = pow10(decimals);
  const intPart = abs / scale;
  const fracPart = (abs % scale).toString().padStart(decimals, "0");

  if (options?.trimTrailingZeros) {
    const trimmed = fracPart.replace(/0+$/, "");
    if (trimmed.length === 0) {
      return `${negative ? "-" : ""}${intPart.toString()}`;
    }
    return `${negative ? "-" : ""}${intPart.toString()}.${trimmed}`;
  }

  return `${negative ? "-" : ""}${intPart.toString()}.${fracPart}`;
}

/**
 * Compute an exact percentage of a base-unit `bigint` amount.
 *
 * Example:
 *   percentageOf(100_000_000n, "33.33") -> 33_330_000n
 *   percentageOf(10_000_000n, "33.3333333") -> 3_333_333n (trunc, never overdraws)
 *
 * Default rounding is `"trunc"` (toward zero) so multiple percentage splits
 * totalling <= 100% can never exceed the source amount.
 */
export function percentageOf(
  baseUnits: bigint,
  percentStr: DecimalInput,
  rounding: RoundingMode = "trunc"
): bigint {
  if (typeof baseUnits !== "bigint") {
    throw new TypeError(`Expected bigint baseUnits, got ${typeof baseUnits}`);
  }

  const { negative, intPart, fracPart } = parseDecimalParts(percentStr);
  if (negative) {
    throw new RangeError(`Percentage must be non-negative, got "${percentStr}"`);
  }

  const fracLen = fracPart.length;
  const percentScaled = BigInt(intPart + fracPart);
  const denominator = 100n * pow10(fracLen);

  if (baseUnits === 0n || percentScaled === 0n) {
    return 0n;
  }

  const isNegBase = baseUnits < 0n;
  const absBase = isNegBase ? -baseUnits : baseUnits;
  const numerator = absBase * percentScaled;

  let quotient = numerator / denominator;
  if (rounding === "half-up") {
    const remainder = numerator % denominator;
    if (remainder * 2n >= denominator) {
      quotient += 1n;
    }
  }

  return isNegBase && quotient > 0n ? -quotient : quotient;
}

/**
 * Calculate the exact execution amount in base units for either a percentage
 * rule or a flat-amount rule.
 */
export function calculateRuleExecutionBaseUnits(
  paymentBaseUnits: bigint,
  ruleAmount: DecimalInput,
  isPercentage: boolean,
  decimals: number = STELLAR_DECIMALS
): bigint {
  if (isPercentage) {
    return percentageOf(paymentBaseUnits, ruleAmount, "trunc");
  }
  return toBaseUnits(ruleAmount, decimals, "trunc");
}

/**
 * Safely parse an optional decimal string/number/bigint into base units.
 * Returns `null` for `null`, `undefined`, or blank strings; throws on invalid text.
 */
export function parseOptionalBaseUnits(
  value: DecimalInput | bigint | null | undefined,
  decimals: number = STELLAR_DECIMALS
): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && value.trim() === "") return null;
  return toBaseUnits(value, decimals);
}

/**
 * Safely coerce a decimal input or already-scaled bigint into base units.
 */
export function coerceToBaseUnits(
  value: DecimalInput | bigint,
  decimals: number = STELLAR_DECIMALS
): bigint {
  if (typeof value === "bigint") return value;
  return toBaseUnits(value, decimals);
}

/**
 * Return `true` when a decimal input contains at least one non-zero digit (`[1-9]`).
 * Distinguishes exact zero (`0`, `"0"`, `"0.0"`, `"-0"`) from positive/negative
 * sub-unit values (e.g. `"0.00000001"`, `1e-8`) that truncate to `0n` base units.
 */
export function hasNonZeroDigits(value: DecimalInput): boolean {
  const { intPart, fracPart } = parseDecimalParts(value);
  return /[1-9]/.test(intPart + fracPart);
}

/**
 * Validate a decimal string/number is strictly positive (> 0) and parseable
 * without floating-point arithmetic. For percentages, also enforces <= 100.
 */
export function validatePositiveAmount(
  value: unknown,
  options?: { isPercentage?: boolean; decimals?: number }
): { ok: true; normalized: string } | { ok: false; error: string } {
  if (typeof value !== "string" && typeof value !== "number") {
    return { ok: false, error: "amount must be a numeric string or number" };
  }

  try {
    const { negative, intPart, fracPart } = parseDecimalParts(value);
    if (negative) {
      return { ok: false, error: "amount must be positive" };
    }

    const digits = intPart + fracPart;
    if (/^0*$/.test(digits)) {
      return { ok: false, error: "amount must be greater than zero" };
    }

    if (options?.isPercentage) {
      const scaled = BigInt(digits);
      const hundred = 100n * pow10(fracPart.length);
      if (scaled > hundred) {
        return { ok: false, error: "percentage amount must not exceed 100" };
      }
      const trimmedFrac = fracPart.replace(/0+$/, "");
      return {
        ok: true,
        normalized: trimmedFrac ? `${intPart}.${trimmedFrac}` : intPart,
      };
    }

    const decimals = options?.decimals ?? STELLAR_DECIMALS;
    const baseUnits = toBaseUnits(value, decimals);
    if (baseUnits <= 0n) {
      return { ok: false, error: `amount is smaller than minimum precision (${decimals} decimals)` };
    }
    return {
      ok: true,
      normalized: fromBaseUnits(baseUnits, decimals, { trimTrailingZeros: true }),
    };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? "Invalid amount" };
  }
}
