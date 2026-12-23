import { z } from "zod";
import { parseRuleAsset } from "../lib/ruleAsset";
import {
  formatZodError,
  positiveStellarAmountSchema,
  stellarMemoSchema,
  ValidationErrorResponse,
} from "./common";
import { ruleActionSchema, ruleLimitsSchema } from "./rules";

export const CHAT_MESSAGE_MIN_LENGTH = 1;
export const CHAT_MESSAGE_MAX_LENGTH = 1000;
export const CHAT_ADVICE_MAX_LENGTH = 2000;

export const chatRequestBodySchema = z.object({
  message: z
    .string({
      error: (issue) =>
        issue.input === undefined ? "A message is required." : "Message must be a string.",
    })
    .trim()
    .min(CHAT_MESSAGE_MIN_LENGTH, "A message is required.")
    .max(
      CHAT_MESSAGE_MAX_LENGTH,
      `Message must be ${CHAT_MESSAGE_MAX_LENGTH} characters or fewer.`,
    ),
});

const aiRuleAssetSchema = z
  .unknown()
  .optional()
  .transform((val, ctx) => {
    if (val === undefined || val === null || val === "") {
      return "XLM" as const;
    }
    const parsed = parseRuleAsset(val);
    if (!parsed) {
      ctx.addIssue({
        code: "custom",
        message: "AI rule asset must be XLM or USDC",
      });
      return z.NEVER;
    }
    return parsed;
  });

const aiRuleIntentBaseSchema = z.object({
  kind: z.literal("rule"),
  trigger: z
    .string({
      error: (issue) =>
        issue.input === undefined ? "AI rule trigger is required" : "AI rule trigger must be a string",
    })
    .trim()
    .min(1, "AI rule trigger cannot be empty")
    .max(200, "AI rule trigger must be 200 characters or fewer"),
  action: ruleActionSchema,
  amount: positiveStellarAmountSchema("amount"),
  isPercentage: z.boolean({
    error: (issue) =>
      issue.input === undefined
        ? "AI rule isPercentage flag is required"
        : "AI rule isPercentage must be a boolean",
  }),
  asset: aiRuleAssetSchema,
  description: z
    .string({
      error: "AI rule description must be a string",
    })
    .trim()
    .min(1, "AI rule description cannot be empty")
    .max(500, "AI rule description must be 500 characters or fewer")
    .optional(),
  memo: stellarMemoSchema.nullable().optional(),
  limits: ruleLimitsSchema,
});

export const aiRuleIntentSchema = aiRuleIntentBaseSchema.superRefine((data, ctx) => {
  if (data.isPercentage && data.amount > 100) {
    ctx.addIssue({
      code: "custom",
      path: ["amount"],
      message: "Percentage rule amount must not exceed 100",
    });
  }
});

export const aiAdviceIntentSchema = z.object({
  kind: z.literal("advice"),
  message: z
    .string({
      error: (issue) =>
        issue.input === undefined ? "Advice message is required" : "Advice message must be a string",
    })
    .trim()
    .min(1, "Advice message cannot be empty")
    .max(
      CHAT_ADVICE_MAX_LENGTH,
      `Advice message must be ${CHAT_ADVICE_MAX_LENGTH} characters or fewer`,
    ),
});

export const chatAiOutputSchema = z
  .discriminatedUnion("kind", [aiRuleIntentBaseSchema, aiAdviceIntentSchema])
  .superRefine((data, ctx) => {
    if (data.kind === "rule" && data.isPercentage && data.amount > 100) {
      ctx.addIssue({
        code: "custom",
        path: ["amount"],
        message: "Percentage rule amount must not exceed 100",
      });
    }
  });

export type ChatRequestBody = z.infer<typeof chatRequestBodySchema>;
export type AiRuleIntent = z.infer<typeof aiRuleIntentSchema>;
export type AiAdviceIntent = z.infer<typeof aiAdviceIntentSchema>;
export type ChatAiOutput = z.infer<typeof chatAiOutputSchema>;

export type ParsedChatAiResult =
  | { ok: true; data: ChatAiOutput }
  | {
      ok: false;
      reason: "empty_response" | "invalid_json" | "invalid_schema";
      userPrompt: string;
      validation?: ValidationErrorResponse;
    };

export function parseChatAiOutput(rawResponse: string | null | undefined): ParsedChatAiResult {
  if (!rawResponse || rawResponse.trim().length === 0) {
    return {
      ok: false,
      reason: "empty_response",
      userPrompt:
        "I did not receive a response from the AI assistant. Please try sending your request again.",
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawResponse);
  } catch {
    return {
      ok: false,
      reason: "invalid_json",
      userPrompt:
        "I received an unreadable response from the AI assistant. Please try rephrasing your request (for example: \"Save 10% of every XLM payment\").",
    };
  }

  const result = chatAiOutputSchema.safeParse(parsedJson);
  if (!result.success) {
    return {
      ok: false,
      reason: "invalid_schema",
      userPrompt:
        "I couldn't safely interpret that as a valid automation rule or financial advice. Please rephrase with a clear action and positive amount (for example: \"Save 10% of every payment\").",
      validation: formatZodError(result.error),
    };
  }

  return { ok: true, data: result.data };
}
