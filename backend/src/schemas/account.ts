import { z } from "zod";
import { positiveStellarAmountSchema } from "./common";

export const accountPlanSchema = z.enum(["free", "premium", "pro"], {
  errorMap: () => ({ message: "plan must be one of: free, premium, pro" }),
});

export const updateAccountBodySchema = z
  .object({
    dailyLimit: positiveStellarAmountSchema("dailyLimit").nullable().optional(),
    weeklyLimit: positiveStellarAmountSchema("weeklyLimit").nullable().optional(),
    plan: accountPlanSchema.nullable().optional(),
  })
  .refine(
    (data) =>
      data.dailyLimit !== undefined ||
      data.weeklyLimit !== undefined ||
      data.plan !== undefined,
    {
      message: "At least one account field (dailyLimit, weeklyLimit, or plan) must be provided",
    },
  );

export type UpdateAccountBody = z.infer<typeof updateAccountBodySchema>;
