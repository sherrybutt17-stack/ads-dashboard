import { describe, it, expect, afterEach, vi } from "vitest";
import type { ReportBrief } from "./brief";

/**
 * The written summary's model calls, with the API faked at `fetch` — the only
 * test of `generateSummary` itself (the route's test fakes it whole).
 *
 * What is pinned here is what the cost ledger needs: every call that went
 * through is counted, on success and on failure alike.
 */

const { generateSummary, SummaryUnavailable } = await import("./summary");

const BRIEF: ReportBrief = {
  clientName: "Acme",
  periodLabel: "Nov 1 – Nov 7",
  platformLabel: "Facebook / Meta",
  currency: "USD",
  facts: [{ label: "Leads", display: "46", change: null }],
  funnel: [],
  campaigns: [],
  anomalies: [],
  insights: [],
  caveats: [],
  allowed: [{ value: 46, kind: "count", label: "Leads" }],
};

function reply(text: string, stop = "end_turn", usage = { input: 3000, output: 600 }) {
  return {
    id: "msg_x",
    type: "message",
    role: "assistant",
    model: "claude-opus-5",
    stop_reason: stop,
    stop_sequence: null,
    content: [{ type: "text", text }],
    usage: {
      input_tokens: usage.input,
      output_tokens: usage.output,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  };
}

/** A fake API that plays back replies in order. */
function fakeApi(...replies: Array<ReturnType<typeof reply>>) {
  const fetch = vi.fn(async () => {
    const next = replies.shift();
    if (!next) throw new Error("no more replies");
    return new Response(JSON.stringify(next), {
      status: 200,
      headers: { "content-type": "application/json", "request-id": "req_x" },
    });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("what a summary draft cost", () => {
  it("adds up both calls when a correction was needed", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    fakeApi(
      reply(JSON.stringify({ headline: "Leads hit 51.", body: "You had 51 leads." })),
      reply(JSON.stringify({ headline: "Leads held at 46.", body: "You had 46 leads." }), "end_turn", {
        input: 3500,
        output: 500,
      }),
    );
    const draft = await generateSummary(BRIEF, "summary");
    expect(draft.retried).toBe(true);
    expect(draft.calls).toBe(2);
    expect(draft.usage).toEqual({ inputTokens: 6500, outputTokens: 1100, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it("🔴 keeps the cost of a reply cut off mid-JSON, on the error", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    fakeApi(reply('{"headline":"Leads held at 4', "max_tokens", { input: 3000, output: 4000 }));
    const err = await generateSummary(BRIEF, "summary").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SummaryUnavailable);
    expect((err as InstanceType<typeof SummaryUnavailable>).spent).toEqual({
      usage: { inputTokens: 3000, outputTokens: 4000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      calls: 1,
      servedModel: "claude-opus-5",
    });
  });

  it("keeps the first call's cost when the correction is the one that fails", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    fakeApi(
      reply(JSON.stringify({ headline: "Leads hit 51.", body: "You had 51 leads." })),
      reply('{"headline":', "max_tokens", { input: 3500, output: 4000 }),
    );
    const err = await generateSummary(BRIEF, "summary").catch((e: unknown) => e);
    expect((err as InstanceType<typeof SummaryUnavailable>).spent).toMatchObject({
      calls: 2,
      usage: { inputTokens: 6500, outputTokens: 4600 },
    });
  });
});
