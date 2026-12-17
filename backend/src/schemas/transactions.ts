import { z } from "zod";

export const transactionsQuerySchema = z.object({
  asset: z
    .preprocess(
      (val) => (typeof val === "string" ? val.trim().toUpperCase() : val),
      z.enum(["XLM", "USDC"], {
        errorMap: () => ({ message: "asset must be either XLM or USDC" }),
      }),
    )
    .optional(),
  type: z
    .preprocess(
      (val) => (typeof val === "string" ? val.trim().toLowerCase() : val),
      z.enum(["save", "invest", "buffer"], {
        errorMap: () => ({ message: "type must be one of: save, invest, buffer" }),
      }),
    )
    .optional(),
  cursor: z.string().optional(),
  page: z.union([z.string(), z.number()]).optional(),
  limit: z.union([z.string(), z.number()]).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

export type TransactionsQuery = z.infer<typeof transactionsQuerySchema>;
