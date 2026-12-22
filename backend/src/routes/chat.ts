// @ts-nocheck
import { FastifyInstance } from "fastify";
import { verifyAuth } from "../middleware/auth";
import { normalizeRuleAsset } from "../lib/ruleAsset";
import { getDb } from "../lib/db";
import { buildAiContext, computeActivityStats, buildRuleContext } from "../lib/insights";
import { createChildLogger } from "../lib/logger";
import { recordRpcError } from "../lib/metrics";
import { safeCacheGet, safeCacheSet } from "../lib/cache";
import { CircuitBreaker, CircuitOpenError, isTransientUpstreamError } from "../lib/circuitBreaker";
import { RATE_LIMIT_TIERS, enforceSlidingRateLimit } from "../lib/rateLimit";
import { parseBody } from "../schemas/common";
import { chatRequestBodySchema, parseChatAiOutput } from "../schemas/chat";
import Groq from "groq-sdk";

const log = createChildLogger("routes:chat");

export const USER_CONTEXT_CACHE_TTL_SECONDS = 60;

export const groqCircuitBreaker = new CircuitBreaker({
  name: "groq",
  failureThreshold: 3,
  resetTimeoutMs: 30_000,
  maxRetries: 2,
  baseDelayMs: 200,
});

/**
 * Load the aggregates the model needs to give personalised advice.
 *
 * Failures are non-fatal: if the query errors the route still answers, just
 * without personalisation, rather than breaking rule creation.
 */
async function loadUserContext(userId: string): Promise<{ activity: string; rules: string }> {
  const cacheKey = `chat:user_context:${userId}`;
  const cached = await safeCacheGet<{ activity: string; rules: string }>(cacheKey);
  if (cached) {
    return cached;
  }

  try {
    const sql = getDb();
    const [txRows, ruleRows] = await Promise.all([
      sql`
        SELECT amount, type, "createdAt"
        FROM   "AutomatedTransaction"
        WHERE  "userId" = ${userId}::uuid
          AND  "createdAt" > NOW() - INTERVAL '90 days'
        ORDER  BY "createdAt" DESC
        LIMIT  500
      `,
      sql`
        SELECT trigger, action, amount, "isPercentage", status
        FROM   "Rule"
        WHERE  "userId" = ${userId}::uuid
        ORDER  BY "createdAt" DESC
        LIMIT  50
      `,
    ]);

    const result = {
      activity: buildAiContext(computeActivityStats(txRows as any[])),
      rules: buildRuleContext(ruleRows as any[]),
    };
    await safeCacheSet(cacheKey, result, USER_CONTEXT_CACHE_TTL_SECONDS);
    return result;
  } catch (err) {
    log.error(
      { userId, err: err instanceof Error ? err.message : String(err) },
      "Failed to load user context for chat",
    );
    return {
      activity: "Transaction history is unavailable for this request.",
      rules: "Rule configuration is unavailable for this request.",
    };
  }
}

export default async function chatRoutes(server: FastifyInstance) {
  server.addHook("onRequest", verifyAuth);

  server.post("/", async (request: any, reply: any) => {
    const chatAllowed = await enforceSlidingRateLimit(
      reply,
      `chat:wallet:${request.user!.publicKey}`,
      RATE_LIMIT_TIERS.chat.max,
      RATE_LIMIT_TIERS.chat.windowSecs,
      "Too many AI chat requests. Please wait a minute.",
    );
    if (!chatAllowed) return;

    const parsedRequest = parseBody(chatRequestBodySchema, request.body, reply);
    if (!parsedRequest.ok) return;
    const { message } = parsedRequest.data;

    if (!process.env.GROQ_API_KEY) {
      return reply.status(500).send({ error: "GROQ_API_KEY is not configured on the server." });
    }

    const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
    const { activity, rules } = await loadUserContext(request.user!.id);

    const systemPrompt = `You are AutoPilot, a financial automation assistant for a Stellar wallet.
The user will describe a rule they want to create or ask for financial coaching advice.

The user's real automation activity (aggregated from their transaction history):
${activity}

The user's configured rules:
${rules}

Decide which of two things the user is asking for.

1. They want to CREATE OR CHANGE an automation rule. Return:
{
  "kind": "rule",
  "trigger": "short phrase for when the rule runs (e.g. 'on every payment received')",
  "action": "save | invest | buffer",
  "amount": number (the value to move, > 0),
  "isPercentage": boolean (true if amount is a %),
  "asset": "XLM | USDC",
  "description": "A short summary of what this rule does",
  "memo": "A short memo for the stellar transaction (max 28 chars)"
}

2. They are asking for ADVICE, an explanation, or a question about their finances. Return:
{
  "kind": "advice",
  "message": "2-4 sentences of specific advice"
}

Rules for advice:
- Cite the user's actual figures above when they are relevant. Prefer "you automated 128.4 XLM this week" over "you have been saving".
- If the figures show no history, say so plainly and explain what would make their rules fire.
- Never invent numbers that do not appear above.
- Be concrete and brief. No markdown, no bullet lists, no preamble.

Asset rules — these matter, the engine routes real funds on them:
- Two assets are supported: XLM (the native asset) and USDC (the stable asset).
- Set "asset" to USDC only when the user clearly means USDC (they say "USDC",
  "dollars", "stablecoin", or "stable"). Otherwise set it to "XLM".
- The "trigger" MUST name the asset it applies to, because the engine matches
  incoming payments against the trigger text:
    * USDC rule  → "on every USDC payment received"
    * XLM rule   → "on every XLM payment received"
    * Either     → "on every payment received"   (omit the asset name)
- Use the asset-agnostic form only when the user genuinely wants the rule to
  fire on any incoming asset.
- Never name one asset in "trigger" while setting "asset" to the other.

Examples:
"save 10% of every payment"        → trigger "on every payment received",      asset "XLM"
"save 20 USDC from my salary"      → trigger "on every USDC payment received", asset "USDC"
"invest 5% of incoming XLM"        → trigger "on every XLM payment received",  asset "XLM"
"put 50 dollars aside each month"  → trigger "monthly",                        asset "USDC"

Return ONLY valid JSON, no markdown formatting.`;

    try {
      const completion = await groqCircuitBreaker.execute(() =>
        groq.chat.completions.create({
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: message },
          ],
          model: "llama-3.3-70b-versatile",
          temperature: 0,
          // Advice replies need more headroom than a bare rule object.
          max_tokens: 512,
          response_format: { type: "json_object" },
        }),
      );

      const responseText = completion.choices[0]?.message?.content;
      const aiResult = parseChatAiOutput(responseText);

      if (!aiResult.ok) {
        request.log.warn(
          { reason: aiResult.reason, issues: aiResult.validation?.issues },
          "Malformed AI response in /api/chat",
        );
        const statusCode = aiResult.reason === "invalid_schema" ? 422 : 502;
        return reply.status(statusCode).send({
          error: aiResult.userPrompt,
          ...(aiResult.validation
            ? {
                details: aiResult.validation.details,
                issues: aiResult.validation.issues,
              }
            : {}),
        });
      }

      if (aiResult.data.kind === "advice") {
        return reply.send({ message: aiResult.data.message });
      }

      const { kind: _kind, ...ruleIntent } = aiResult.data;

      // The model can emit an asset that contradicts its own trigger text.
      // Reconcile them here so the matcher and the executor agree.
      const { asset, trigger, corrected } = normalizeRuleAsset(ruleIntent);
      const reqLog = request.log?.child
        ? request.log.child({ module: "routes:chat", userId: request.user!.id })
        : log.child({ userId: request.user!.id });
      if (corrected) {
        reqLog.warn(
          { asset, trigger, modelAsset: ruleIntent.asset },
          "Reconciled rule asset with trigger text",
        );
      }

      return reply.send({ rule: { ...ruleIntent, asset, trigger } });
    } catch (err: any) {
      recordRpcError("groq");
      const reqLog = request.log?.child
        ? request.log.child({ module: "routes:chat", userId: request.user!.id })
        : log.child({ userId: request.user!.id });
      reqLog.error({ err: err?.message ?? String(err) }, "AI rule parsing failed");

      if (err instanceof CircuitOpenError || isTransientUpstreamError(err)) {
        const retryAfter =
          err instanceof CircuitOpenError
            ? err.retryAfterSeconds
            : groqCircuitBreaker.getRetryAfterSeconds();
        reply.header("Retry-After", String(retryAfter));
        return reply.status(503).send({
          error: "AI service is temporarily unavailable. Please retry shortly.",
          retryAfterSeconds: retryAfter,
        });
      }

      return reply.status(500).send({ error: "Failed to parse rule intent via AI." });
    }
  });
}
