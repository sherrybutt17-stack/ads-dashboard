import Anthropic from "@anthropic-ai/sdk";
import { NO_USAGE, type TokenUsage } from "./usage";

/**
 * The Anthropic side: the written weekly summary ("Draft with AI") is drafted
 * with Claude. "Ask about [client]" runs on OpenAI (`./openai`).
 */

export { NO_USAGE, addUsage, costMicros, type TokenUsage } from "./usage";

/** The token counts from one Claude response, with the SDK's nulls read as zero. */
export function usageOf(response: { usage?: Anthropic.Usage | null }): TokenUsage {
  const u = response.usage;
  if (!u) return { ...NO_USAGE };
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

export function anthropicConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}
