import { z } from "zod";
import { positiveStellarAmountSchema } from "./common";

export const vaultTypeParamsSchema = z.object({
  type: z.enum(["savings", "investment"], {
    errorMap: () => ({
      message: "Invalid vault type. Must be one of: savings, investment",
    }),
  }),
});

export const vaultAssetSchema = z.preprocess(
  (val) => (typeof val === "string" ? val.trim().toLowerCase() : val),
  z.enum(["xlm", "usdc"], {
    errorMap: () => ({ message: "asset must be either xlm or usdc" }),
  }),
);

export const vaultPrepareWithdrawBodySchema = z.object({
  asset: vaultAssetSchema.optional().default("xlm"),
  amount: positiveStellarAmountSchema("amount"),
});

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const vaultWithdrawBodySchema = z.object({
  signedTxXdr: z
    .string({
      required_error:
        "Cryptographic authorization required: Vault withdrawals must be signed using your connected Web3 wallet (Varial). " +
        "Call /api/vault/:type/withdraw/prepare to prepare the unsigned transaction, sign with Varial, and submit signedTxXdr.",
      invalid_type_error: "signedTxXdr must be a base64 XDR string",
    })
    .trim()
    .min(1, "signedTxXdr cannot be empty")
    .max(65536, "signedTxXdr exceeds maximum allowed size")
    .refine(
      (val) => val.length % 4 === 0 && BASE64_PATTERN.test(val),
      "signedTxXdr must be valid base64 XDR",
    ),
  asset: vaultAssetSchema.optional(),
  amount: positiveStellarAmountSchema("amount").optional(),
});

export type VaultTypeParams = z.infer<typeof vaultTypeParamsSchema>;
export type VaultPrepareWithdrawBody = z.infer<typeof vaultPrepareWithdrawBodySchema>;
export type VaultWithdrawBody = z.infer<typeof vaultWithdrawBodySchema>;
