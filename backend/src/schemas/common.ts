import { StrKey } from "@stellar/stellar-sdk";
import { z, ZodError } from "zod";

export interface ValidationReply {
  status(statusCode: number): {
    send(payload: unknown): unknown;
  };
}

export const MAX_STELLAR_AMOUNT = 1_000_000_000;
export const MAX_STELLAR_DECIMALS = 7;
export const MAX_STELLAR_MEMO_BYTES = 28;

export interface ValidationIssue {
  path: string;
  message: string;
  code: string;
}

export interface ValidationErrorResponse {
  error: string;
  details: {
    fieldErrors: Record<string, string[] | undefined>;
    formErrors: string[];
  };
  issues: ValidationIssue[];
}

export function formatZodError(error: ZodError): ValidationErrorResponse {
  const flattened = error.flatten();
  const issues: ValidationIssue[] = error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join(".") : "_root",
    message: issue.message,
    code: issue.code,
  }));

  return {
    error: issues[0]?.message ?? "Validation failed",
    details: {
      fieldErrors: flattened.fieldErrors,
      formErrors: flattened.formErrors,
    },
    issues,
  };
}

export function sendValidationError(
  reply: ValidationReply,
  error: ZodError,
  extra?: Record<string, unknown>,
) {
  return reply.status(400).send({
    ...formatZodError(error),
    ...extra,
  });
}

export function parseParams<T>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  params: unknown,
  reply: ValidationReply,
): { ok: true; data: T } | { ok: false } {
  const result = schema.safeParse(params === undefined ? {} : params);
  if (!result.success) {
    sendValidationError(reply, result.error);
    return { ok: false };
  }
  return { ok: true, data: result.data };
}

export function parseQuery<T>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  query: unknown,
  reply: ValidationReply,
): { ok: true; data: T } | { ok: false } {
  const result = schema.safeParse(query === undefined ? {} : query);
  if (!result.success) {
    sendValidationError(reply, result.error);
    return { ok: false };
  }
  return { ok: true, data: result.data };
}

export function parseBody<T>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  body: unknown,
  reply: ValidationReply,
  extraOnError?: (error: ZodError) => Record<string, unknown> | undefined,
): { ok: true; data: T } | { ok: false } {
  const result = schema.safeParse(body === undefined ? {} : body);
  if (!result.success) {
    sendValidationError(reply, result.error, extraOnError?.(result.error));
    return { ok: false };
  }
  return { ok: true, data: result.data };
}

function countDecimalPlaces(num: number): number {
  const str = num.toString().toLowerCase();
  const [mantissa, expStr] = str.split("e");
  const fracLen = (mantissa.split(".")[1] ?? "").length;
  if (!expStr) return fracLen;
  const exp = Number(expStr);
  return Math.max(0, fracLen - exp);
}

interface AmountValidationOptions {
  fieldName: string;
  allowZero: boolean;
  max: number;
}

function validateStellarAmountValue(
  val: unknown,
  options: AmountValidationOptions,
): { ok: true; value: number } | { ok: false; error: string } {
  const { fieldName, allowZero, max } = options;

  if (val === undefined || val === null || val === "") {
    return { ok: false, error: `${fieldName} is required` };
  }

  let parsed: number;

  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      return { ok: false, error: `${fieldName} must be a finite number` };
    }
    if (countDecimalPlaces(val) > MAX_STELLAR_DECIMALS) {
      return {
        ok: false,
        error: `${fieldName} cannot have more than ${MAX_STELLAR_DECIMALS} decimal places`,
      };
    }
    parsed = val;
  } else if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
      return { ok: false, error: `${fieldName} must be a valid decimal number` };
    }
    const dotIndex = trimmed.indexOf(".");
    const decimals = dotIndex === -1 ? 0 : trimmed.length - dotIndex - 1;
    if (decimals > MAX_STELLAR_DECIMALS) {
      return {
        ok: false,
        error: `${fieldName} cannot have more than ${MAX_STELLAR_DECIMALS} decimal places`,
      };
    }
    parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: `${fieldName} must be a finite number` };
    }
  } else {
    return { ok: false, error: `${fieldName} must be a number` };
  }

  if (allowZero ? parsed < 0 : parsed <= 0) {
    return {
      ok: false,
      error: allowZero
        ? `${fieldName} must be 0 or greater`
        : `${fieldName} must be a positive number greater than 0`,
    };
  }

  if (parsed > max) {
    return { ok: false, error: `${fieldName} must not exceed ${max}` };
  }

  return { ok: true, value: parsed };
}

export function positiveStellarAmountSchema(
  fieldName = "amount",
  max = MAX_STELLAR_AMOUNT,
): z.ZodEffects<z.ZodTypeAny, number, unknown> {
  return z.unknown().transform((val, ctx) => {
    const result = validateStellarAmountValue(val, { fieldName, allowZero: false, max });
    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.error,
      });
      return z.NEVER;
    }
    return result.value;
  });
}

export function nonNegativeStellarAmountSchema(
  fieldName = "amount",
  max = MAX_STELLAR_AMOUNT,
): z.ZodEffects<z.ZodTypeAny, number, unknown> {
  return z.unknown().transform((val, ctx) => {
    const result = validateStellarAmountValue(val, { fieldName, allowZero: true, max });
    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.error,
      });
      return z.NEVER;
    }
    return result.value;
  });
}

export const stellarPublicKeySchema = z
  .string({
    required_error: "publicKey is required",
    invalid_type_error: "publicKey must be a string",
  })
  .trim()
  .min(1, "publicKey is required")
  .refine((val) => StrKey.isValidEd25519PublicKey(val), {
    message: "Invalid Stellar public key format",
  });

export function uuidSchema(label = "id") {
  return z
    .string({
      required_error: `${label} is required`,
      invalid_type_error: `${label} must be a string`,
    })
    .trim()
    .uuid(`Invalid ${label} format`);
}

export const stellarMemoSchema = z
  .string({
    invalid_type_error: "memo must be a string",
  })
  .trim()
  .refine(
    (val) => Buffer.byteLength(val, "utf8") <= MAX_STELLAR_MEMO_BYTES,
    `memo must be ${MAX_STELLAR_MEMO_BYTES} bytes or fewer for Stellar transactions`,
  );
