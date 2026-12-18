import { z } from "zod";
import { parseRuleAsset } from "../lib/ruleAsset";
import {
  nonNegativeStellarAmountSchema,
  positiveStellarAmountSchema,
  uuidSchema,
} from "./common";

export const goalParamsSchema = z.object({
  id: uuidSchema("goal id"),
});

export const goalAssetSchema = z
  .unknown()
  .optional()
  .transform((val, ctx) => {
    if (val === undefined || val === null || val === "") {
      return "XLM" as const;
    }
    const parsed = parseRuleAsset(val);
    if (!parsed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "asset must be either XLM or USDC",
      });
      return z.NEVER;
    }
    return parsed;
  });

export const createGoalBodySchema = z.object({
  name: z
    .string({
      required_error: "Goal name is required.",
      invalid_type_error: "Goal name must be a string.",
    })
    .trim()
    .min(1, "Goal name is required.")
    .max(60, "Goal name must be 60 characters or fewer."),
  targetAmount: positiveStellarAmountSchema("targetAmount"),
  emoji: z
    .string({
      invalid_type_error: "emoji must be a string",
    })
    .trim()
    .max(16, "emoji must be 16 characters or fewer")
    .optional()
    .transform((val) => (val && val.length > 0 ? val : "🎯")),
  asset: goalAssetSchema,
});

export const updateGoalBodySchema = z
  .object({
    linkedRuleId: z
      .string({
        invalid_type_error: "linkedRuleId must be a string or null",
      })
      .trim()
      .uuid("Invalid linkedRuleId format")
      .nullable()
      .optional(),
    currentAmount: nonNegativeStellarAmountSchema("currentAmount").nullable().optional(),
  })
  .refine(
    (data) => data.linkedRuleId !== undefined || data.currentAmount !== undefined,
    {
      message: "At least one field (linkedRuleId or currentAmount) must be provided",
    },
  );

export type GoalParams = z.infer<typeof goalParamsSchema>;
export type CreateGoalBody = z.infer<typeof createGoalBodySchema>;
export type UpdateGoalBody = z.infer<typeof updateGoalBodySchema>;
