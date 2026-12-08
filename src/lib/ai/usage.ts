/**
 * Tokens and what they cost, whichever provider served them.
 *
 * ── Why the price list lives in code ───────────────────────────────────
 *
 * Every AI request is written to `ai_usage` with its token counts AND a cost
 * worked out here, so "what does an answer cost us?" is one query. The raw
 * token counts are kept beside the cost, so a price change can be re-applied
 * to old rows; the cost column is a convenience, not the record.
 *
 * Prices are US dollars per million tokens, which is the same number as
 * millionths of a dollar per token — the unit `cost_micros` is stored in.
 * Standard tier, prompts under the providers' long-context thresholds (272K
 * input tokens for OpenAI): nothing here comes near them.
 */

export interface TokenUsage {
  /** Input tokens billed at the full input price (cache reads and writes excluded). */
  inputTokens: number;
  /** All output, reasoning included — both providers bill reasoning as output. */
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const NO_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const PRICES: Record<string, Price> = {
  // OpenAI — "Ask about [client]". From OpenAI's pricing page, 4 Dec 2026.
  // Cache writes at 1.25× input, as listed for Astra and Sol.
  "gpt-6.2-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  "gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-6.1-terra": { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0.9375 },
  // Anthropic — the written weekly summary.
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

/**
 * Used for a model the list does not know. The dearest price on it, so an
 * unknown model reads as expensive rather than free.
 */
const UNKNOWN_PRICE: Price = PRICES["gpt-6.2-astra"];

/** The list entry for a served model id, dated snapshots included ("gpt-6.2-sol-2026-10-01"). */
function priceFor(model: string): Price {
  if (PRICES[model]) return PRICES[model];
  const base = Object.keys(PRICES)
    .filter((k) => model.startsWith(`${k}-`))
    .sort((a, b) => b.length - a.length)[0];
  return base ? PRICES[base] : UNKNOWN_PRICE;
}

/** Millionths of a US dollar. */
export function costMicros(model: string, usage: TokenUsage): number {
  const p = priceFor(model);
  return Math.round(
    usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * p.cacheRead +
      usage.cacheWriteTokens * p.cacheWrite,
  );
}
