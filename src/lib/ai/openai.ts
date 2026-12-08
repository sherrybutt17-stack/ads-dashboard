import OpenAI from "openai";
import type { Response as OpenAIResponse } from "openai/resources/responses/responses";
import { NO_USAGE, type TokenUsage } from "./usage";
import type { AskTier } from "./ask/shared";

/**
 * The OpenAI side: "Ask about [client]" runs on OpenAI's Responses API.
 *
 * ── Models ──────────────────────────────────────────────────────────────
 *
 * Full answers: GPT-6.2 Sol, OpenAI's model "to balance intelligence and
 * cost" ($2 / $10 per million tokens). Quick answers, once the month's full
 * answers are used: GPT-6 Luna, its cheapest ($0.10 / $0.50). Both can be
 * changed without a code change — OPENAI_ASK_MODEL and OPENAI_ASK_QUICK_MODEL
 * — because OpenAI retires models often (the GPT-5 family on 11 Dec 2026). A
 * model missing from the price list in `./usage` is costed at the dearest
 * price on it, never as free.
 */

const DEFAULT_MODELS: Record<AskTier, string> = {
  full: "gpt-6.2-sol",
  quick: "gpt-6-luna",
};

/** The models Ask uses now, read per request so a change of setting needs no restart. */
export function askModels(): Record<AskTier, string> {
  return {
    full: process.env.OPENAI_ASK_MODEL?.trim() || DEFAULT_MODELS.full,
    quick: process.env.OPENAI_ASK_QUICK_MODEL?.trim() || DEFAULT_MODELS.quick,
  };
}

export function openaiConfigured(): boolean {
  return Boolean(process.env.OPENAI_API_KEY);
}

/**
 * A client sized to the request that uses it.
 *
 * 🔴 The SDK's own defaults are a 10-minute timeout and two retries. A Vercel
 * function is killed at its `maxDuration`, and a kill runs no `catch` and no
 * `finally` — so the ledger row would be left half-written. With retries one
 * call can take (retries + 1) × timeout plus any wait the API asks for, so a
 * caller with a hard deadline passes `maxRetries: 0` and retries itself (Ask
 * does).
 *
 * Made per call, never at module load, so a test can swap it.
 */
export function createOpenAI(opts: { timeoutMs?: number; maxRetries?: number } = {}): OpenAI {
  return new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    timeout: opts.timeoutMs ?? 60_000,
    maxRetries: opts.maxRetries ?? 1,
  });
}

/**
 * The token counts from one Responses API reply.
 *
 * OpenAI's `input_tokens` is the whole prompt, cache reads and writes
 * included; they are split out here so each is costed at its own price.
 * `output_tokens` already includes the hidden reasoning, which is billed as
 * output.
 */
export function usageOfResponse(response: Pick<OpenAIResponse, "usage">): TokenUsage {
  const u = response.usage;
  if (!u) return { ...NO_USAGE };
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const written = u.input_tokens_details?.cache_write_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (u.input_tokens ?? 0) - cached - written),
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: written,
  };
}
