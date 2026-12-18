import { z } from "zod";
import { stellarPublicKeySchema } from "./common";

export const authChallengeBodySchema = z.object({
  publicKey: stellarPublicKeySchema,
});

export const authLoginBodySchema = z.object({
  publicKey: stellarPublicKeySchema,
  challengeId: z
    .string({
      required_error: "challengeId and signature are required",
      invalid_type_error: "challengeId must be a string",
    })
    .trim()
    .min(1, "challengeId and signature are required")
    .uuid("Invalid challengeId format"),
  signature: z
    .string({
      required_error: "challengeId and signature are required",
      invalid_type_error: "signature must be a string",
    })
    .trim()
    .min(1, "challengeId and signature are required")
    .max(256, "Invalid signature length"),
});

export type AuthChallengeBody = z.infer<typeof authChallengeBodySchema>;
export type AuthLoginBody = z.infer<typeof authLoginBodySchema>;
