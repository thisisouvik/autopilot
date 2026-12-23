import { z } from "zod";
import { parseRuleAsset } from "../lib/ruleAsset";
import { positiveStellarAmountSchema, stellarMemoSchema, uuidSchema } from "./common";

export const ruleParamsSchema = z.object({
  id: uuidSchema("rule id"),
});

export const ruleActionSchema = z.preprocess(
  (val) => (typeof val === "string" ? val.trim().toLowerCase() : val),
  z.enum(["save", "invest", "buffer"], {
    error: "action must be one of: save, invest, buffer",
  }),
);

export const ruleStatusSchema = z.enum(["active", "paused"], {
  error: "status must be either active or paused",
});

export const ruleLimitsSchema = z
  .object({
    maxPerMonth: positiveStellarAmountSchema("maxPerMonth").nullable().optional(),
  })
  .nullable()
  .optional();

export const ruleAssetOptionalSchema = z
  .unknown()
  .optional()
  .transform((val, ctx) => {
    if (val === undefined || val === null || val === "") {
      return undefined;
    }
    const parsed = parseRuleAsset(val);
    if (!parsed) {
      ctx.addIssue({
        code: "custom",
        message: "asset must be either XLM or USDC",
      });
      return z.NEVER;
    }
    return parsed;
  });

export const createRuleBodySchema = z
  .object({
    trigger: z
      .string({
        error: (issue) =>
          issue.input === undefined ? "trigger is required" : "trigger must be a string",
      })
      .trim()
      .min(1, "trigger is required")
      .max(200, "trigger must be 200 characters or fewer"),
    action: ruleActionSchema,
    amount: positiveStellarAmountSchema("amount"),
    isPercentage: z
      .boolean({
        error: "isPercentage must be a boolean",
      })
      .optional()
      .default(false),
    asset: ruleAssetOptionalSchema,
    limits: ruleLimitsSchema,
    status: ruleStatusSchema.optional().default("active"),
    memo: stellarMemoSchema.nullable().optional(),
    description: z
      .string({
        error: "description must be a string",
      })
      .trim()
      .max(500, "description must be 500 characters or fewer")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.isPercentage && data.amount > 100) {
      ctx.addIssue({
        code: "custom",
        path: ["amount"],
        message: "Percentage amount must not exceed 100",
      });
    }
  });

export const updateRuleBodySchema = z.object({
  status: ruleStatusSchema,
});

export type RuleParams = z.infer<typeof ruleParamsSchema>;
export type CreateRuleBody = z.infer<typeof createRuleBodySchema>;
export type UpdateRuleBody = z.infer<typeof updateRuleBodySchema>;
