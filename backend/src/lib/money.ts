/**
 * lib/money.ts
 *
 * Deterministic fixed-point BigInt arithmetic for multi-chain token amounts.
 * Avoids IEEE-754 floating-point drift across Stellar (7 decimals),
 * USDC/EVM stablecoins (6 decimals), Solana (9 decimals), and EVM (18 decimals).
 */

export const STELLAR_DECIMALS = 7;
export const USDC_EVM_DECIMALS = 6;
export const SOLANA_DECIMALS = 9;
export const EVM_DECIMALS = 18;

const MAX_SUPPORTED_DECIMALS = 36;
const DECIMAL_PATTERN = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/;
const SCIENTIFIC_PATTERN = /^([+-]?)(\d+(?:\.\d*)?|\.\d+)[eE]([+-]?\d+)$/;

function assertValidDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_SUPPORTED_DECIMALS) {
    throw new RangeError(
      `decimals must be an integer between 0 and ${MAX_SUPPORTED_DECIMALS} (received ${decimals})`,
    );
  }
}

/**
 * Expand scientific notation (e.g. "1e-7", "2.5e18") into a plain decimal string
 * using pure string manipulation with zero floating-point math.
 */
function expandScientificNotation(raw: string): string {
  const match = raw.match(SCIENTIFIC_PATTERN);
  if (!match) return raw;

  const [, sign, mantissa, expStr] = match;
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isSafeInteger(exp)) {
    throw new RangeError(`Exponent out of supported range in "${raw}"`);
  }

  const dotIndex = mantissa.indexOf(".");
  const rawDigits =
    dotIndex === -1
      ? mantissa
      : mantissa.slice(0, dotIndex) + mantissa.slice(dotIndex + 1);
  const digits = rawDigits.replace(/^0+/, "") || "0";
  if (digits === "0") return "0";

  const fracLen = dotIndex === -1 ? 0 : mantissa.length - dotIndex - 1;
  const shift = exp - fracLen;

  if (shift >= 0) {
    return `${sign}${digits}${"0".repeat(shift)}`;
  }

  const decimalPos = digits.length + shift;
  if (decimalPos > 0) {
    return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
  }

  return `${sign}0.${"0".repeat(-decimalPos)}${digits}`;
}

function parseNormalizedDecimal(raw: string): {
  negative: boolean;
  intPart: string;
  fracPart: string;
} {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Decimal string cannot be empty");
  }

  const expanded = expandScientificNotation(trimmed);
  const match = expanded.match(DECIMAL_PATTERN);
  if (!match) {
    throw new Error(`Invalid decimal string: "${raw}"`);
  }

  const sign = match[1];
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? match[4] ?? "";

  return {
    negative: sign === "-",
    intPart,
    fracPart,
  };
}

function pow10(exp: number): bigint {
  return 10n ** BigInt(exp);
}

/**
 * Convert a decimal string into exact BigInt base units for the given decimals.
 *
 * Examples:
 *   toBaseUnits("10.5", 7)         -> 105000000n
 *   toBaseUnits("0.0000001", 7)    -> 1n
 *   toBaseUnits("1.000000000000000001", 18) -> 1000000000000000001n
 */
export function toBaseUnits(
  decimalStr: string,
  decimals = STELLAR_DECIMALS,
): bigint {
  assertValidDecimals(decimals);
  if (typeof decimalStr !== "string") {
    throw new TypeError("decimalStr must be a string");
  }

  const { negative, intPart, fracPart } = parseNormalizedDecimal(decimalStr);
  const significantFrac = fracPart.replace(/0+$/, "");

  if (significantFrac.length > decimals) {
    throw new RangeError(
      `Amount "${decimalStr}" exceeds ${decimals} decimal places`,
    );
  }

  const paddedFrac = significantFrac.padEnd(decimals, "0");
  const combined = `${intPart}${paddedFrac}`.replace(/^0+/, "") || "0";
  const value = BigInt(combined);

  if (value === 0n) return 0n;
  return negative ? -value : value;
}

/**
 * Convert a BigInt base-unit integer into a fixed-point decimal string
 * padded to `decimals` fractional digits.
 *
 * Examples:
 *   fromBaseUnits(1n, 7)         -> "0.0000001"
 *   fromBaseUnits(105000000n, 7) -> "10.5000000"
 */
export function fromBaseUnits(
  amount: bigint,
  decimals = STELLAR_DECIMALS,
): string {
  assertValidDecimals(decimals);
  if (typeof amount !== "bigint") {
    throw new TypeError("amount must be a bigint");
  }

  const negative = amount < 0n;
  const abs = negative ? -amount : amount;

  if (decimals === 0) {
    return `${negative ? "-" : ""}${abs.toString()}`;
  }

  const scale = pow10(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, "0");

  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

/**
 * Format base units for human-readable messages (trims redundant trailing zeros).
 */
export function formatDisplayUnits(
  amount: bigint,
  decimals = STELLAR_DECIMALS,
): string {
  const full = fromBaseUnits(amount, decimals);
  if (!full.includes(".")) return full;
  return full.replace(/\.?0+$/, "");
}

/**
 * Compute `amount * (percentStr / 100)` using exact BigInt arithmetic,
 * truncating toward zero so splits never overshoot the source amount.
 *
 * Examples:
 *   percentageOf(100_0000000n, "33.33") -> 33_3300000n
 *   percentageOf(1n, "50")              -> 0n
 */
export function percentageOf(amount: bigint, percentStr: string): bigint {
  if (typeof amount !== "bigint") {
    throw new TypeError("amount must be a bigint");
  }
  if (typeof percentStr !== "string") {
    throw new TypeError("percentStr must be a string");
  }

  const { negative, intPart, fracPart } = parseNormalizedDecimal(percentStr);
  if (negative) {
    throw new RangeError(`Percentage cannot be negative: "${percentStr}"`);
  }

  const trimmedFrac = fracPart.replace(/0+$/, "");
  const fracDecimals = trimmedFrac.length;
  const scale = pow10(fracDecimals);
  const percentNumerator = BigInt(`${intPart}${trimmedFrac}`.replace(/^0+/, "") || "0");
  const maxNumerator = 100n * scale;

  if (percentNumerator > maxNumerator) {
    throw new RangeError(`Percentage cannot exceed 100%: "${percentStr}"`);
  }

  if (amount === 0n || percentNumerator === 0n) {
    return 0n;
  }

  return (amount * percentNumerator) / maxNumerator;
}

/**
 * Parse a `bigint | string | number` input into BigInt base units without
 * floating-point multiplication or division.
 */
export function parseToBaseUnits(
  value: bigint | string | number,
  decimals = STELLAR_DECIMALS,
): bigint {
  assertValidDecimals(decimals);
  if (typeof value === "bigint") return value;
  if (typeof value === "string") return toBaseUnits(value, decimals);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Amount must be a finite number (received ${value})`);
    }
    return toBaseUnits(String(value), decimals);
  }
  throw new TypeError(`Unsupported amount type: ${typeof value}`);
}
