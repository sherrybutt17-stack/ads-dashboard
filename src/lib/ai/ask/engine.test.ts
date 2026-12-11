import { describe, it, expect, beforeEach, vi } from "vitest";
import OpenAI from "openai";
import type { Client } from "@/db/schema";
import type { ToolResult } from "./tools";

/**
 * The answer loop, with a scripted model in place of OpenAI's Responses API
 * and the two lookups faked. What is under test is the loop: tool calls, the
 * figure check, the one correction round, and how each way of going wrong
 * ends.
 */

const runTool = vi.fn<(...args: unknown[]) => Promise<ToolResult>>(async () => ({
  text: "PLATFORM: Meta\nAd spend: $2,847.32\nLeads: 46\nCost per lead: $61.90",
  figures: [
    { value: 2847.32, kind: "money", label: "Ad spend" },
    { value: 46, kind: "count", label: "Leads" },
    { value: 61.9, kind: "money", label: "Cost per lead" },
  ],
  source: { platform: "meta", platformLabel: "Meta", period: "last_30_days", label: "4 Nov – 3 Dec 2026" },
  isError: false,
}));

// The real tool definitions are kept; nothing they would load may run.
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/metrics/dashboard", () => ({ loadDashboard: vi.fn() }));
vi.mock("@/lib/budgets", () => ({ loadPacing: vi.fn() }));

vi.mock("./tools", async (importOriginal) => {
  const real = await importOriginal<typeof import("./tools")>();
  return { ...real, runTool: (...args: unknown[]) => runTool(...args) };
});

const { answerQuestion } = await import("./engine");

const client = { id: "c1", name: "Kugler Vision", timezone: "America/Chicago", agencyId: "a1" } as Client;
const NOW = new Date("2026-12-04T16:00:00Z");

/** A Responses API reply, as much of it as the loop reads. */
type Scripted = {
  status?: string;
  model?: string;
  output: Array<Record<string, unknown>>;
  output_text?: string;
  incomplete_details?: { reason: string } | null;
  error?: { message: string } | null;
  usage?: Record<string, unknown>;
};

const usage = (input: number, output: number, cached = 0) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 },
  output_tokens: output,
  output_tokens_details: { reasoning_tokens: Math.round(output / 2) },
  total_tokens: input + output,
});

const reasoning = (id: string) => ({ type: "reasoning", id, summary: [], encrypted_content: `enc-${id}` });

function toolCalls(...calls: Array<{ id: string; args: Record<string, unknown>; name?: string }>): Scripted {
  return {
    status: "completed",
    model: "gpt-6.2-sol",
    usage: usage(1500, 120),
    output: [
      reasoning("rs_1"),
      ...calls.map((c) => ({
        type: "function_call",
        id: `fc_${c.id}`,
        call_id: c.id,
        name: c.name ?? "get_performance",
        arguments: JSON.stringify(c.args),
        status: "completed",
      })),
    ],
    output_text: "",
  };
}

const toolCall = (id: string, args: Record<string, unknown>, name?: string) => toolCalls({ id, args, name });

function final(outcome: string, answer: string): Scripted {
  const text = JSON.stringify({ outcome, answer });
  return {
    status: "completed",
    model: "gpt-6.2-sol",
    usage: usage(3000, 400),
    output: [
      reasoning("rs_2"),
      { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] },
    ],
    output_text: text,
  };
}

/** A model that plays back replies in order and records every request. */
function scriptedModel(...script: Array<Scripted | Error>) {
  const requests: Array<Record<string, unknown>> = [];
  const options: Array<Record<string, unknown>> = [];
  const create = vi.fn(async (params: Record<string, unknown>, opts: Record<string, unknown> = {}) => {
    // A snapshot: the loop keeps pushing to the same input array.
    requests.push(structuredClone(params));
    options.push(opts);
    const next = script.shift();
    if (!next) throw new Error("the script ran out");
    if (next instanceof Error) throw next;
    return next;
  });
  return { openai: { responses: { create } } as unknown as OpenAI, requests, options, create };
}

const inputOf = (req: Record<string, unknown>) => req.input as Array<Record<string, unknown>>;

const ask = (openai: OpenAI, over: Partial<Parameters<typeof answerQuestion>[0]> = {}) =>
  answerQuestion({
    client,
    platforms: ["meta", "google"],
    question: "How did Meta do in the last 30 days?",
    tier: "full",
    now: NOW,
    openai,
    ...over,
  });

const busy = () => new OpenAI.APIError(503, undefined, "Service unavailable", new Headers());

beforeEach(() => {
  runTool.mockClear();
});

describe("a question answered", () => {
  it("looks up the figures, answers from them, and adds up every call it made", async () => {
    const m = scriptedModel(
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      final("answered", "Meta spent $2,847.32 in the last 30 days for 46 leads, $61.90 each."),
    );
    const out = await ask(m.openai);

    expect(out).toMatchObject({ status: "answered", flagged: [], calls: 2, servedModel: "gpt-6.2-sol", error: null });
    expect(out.answer).toContain("$2,847.32");
    expect(out.usage).toEqual({ inputTokens: 4500, outputTokens: 520, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(out.sources).toEqual([
      { platform: "meta", platformLabel: "Meta", period: "last_30_days", label: "4 Nov – 3 Dec 2026" },
    ]);
    // The second round carries the model's own items — its encrypted reasoning
    // included — then the result, under the call's own id.
    const second = inputOf(m.requests[1]);
    expect(second.map((i) => i.type ?? i.role)).toEqual(["user", "reasoning", "function_call", "function_call_output"]);
    expect(second[1]).toMatchObject({ encrypted_content: "enc-rs_1" });
    expect(second[3]).toMatchObject({ type: "function_call_output", call_id: "t1" });
    expect(String(second[3].output)).toContain("Ad spend: $2,847.32");
  });

  it("splits cached input out of OpenAI's input count, so each is costed at its own price", async () => {
    const m = scriptedModel({ ...final("answered", "Nothing to report."), usage: usage(3000, 400, 1200) });
    const out = await ask(m.openai);
    expect(out.usage).toEqual({ inputTokens: 1800, outputTokens: 400, cacheReadTokens: 1200, cacheWriteTokens: 0 });
  });

  it("asks the right model, the right way, for each tier", async () => {
    const full = scriptedModel(final("answered", "Nothing to report."));
    await ask(full.openai);
    expect(full.requests[0]).toMatchObject({
      model: "gpt-6.2-sol",
      reasoning: { effort: "medium" },
      text: { format: { type: "json_schema", name: "ask_answer", strict: true } },
      // Nothing kept at OpenAI; reasoning comes back encrypted instead.
      store: false,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "ask-c1",
    });
    expect(String(full.requests[0].instructions)).toContain("USE ONLY NUMBERS THE TOOLS RETURNED");
    const tools = full.requests[0].tools as Array<{
      type: string;
      strict: boolean;
      parameters: { properties: { platform: { enum: string[] } }; additionalProperties: boolean };
    }>;
    expect(tools[0]).toMatchObject({ type: "function", strict: true });
    expect(tools[0].parameters.properties.platform.enum).toEqual(["meta", "google"]);
    expect(tools[0].parameters.additionalProperties).toBe(false);

    const quick = scriptedModel(final("answered", "Nothing to report."));
    await ask(quick.openai, { tier: "quick" });
    expect(quick.requests[0]).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "low" },
      max_output_tokens: 6000,
    });
  });

  it("uses the model it is given — the one the route reserved under", async () => {
    const m = scriptedModel(final("answered", "Nothing to report."));
    await ask(m.openai, { model: "gpt-6.2-astra" });
    expect(m.requests[0]).toMatchObject({ model: "gpt-6.2-astra" });
  });

  it("🔴 never lets the SDK retry, so no call can outrun the route's limit", async () => {
    const m = scriptedModel(final("answered", "Nothing to report."));
    await ask(m.openai);
    expect(m.options[0]).toMatchObject({ maxRetries: 0 });
    expect(Number(m.options[0].timeout)).toBeLessThanOrEqual(50_000);
  });

  it("looks a repeated lookup up once", async () => {
    const m = scriptedModel(
      toolCalls(
        { id: "t1", args: { platform: "meta", period: "last_30_days" } },
        { id: "t2", args: { platform: "meta", period: "last_30_days" } },
      ),
      final("answered", "Meta spent $2,847.32."),
    );
    await ask(m.openai);
    expect(runTool).toHaveBeenCalledTimes(1);
    // Both calls still get their answer back, each under its own id.
    const outputs = inputOf(m.requests[1]).filter((i) => i.type === "function_call_output");
    expect(outputs.map((o) => o.call_id)).toEqual(["t1", "t2"]);
  });

  it("answers a malformed call with the tool's own correction, not a crash", async () => {
    const m = scriptedModel(
      { ...toolCall("t1", {}), output: [{ type: "function_call", call_id: "t1", name: "get_performance", arguments: "{not json" }] },
      final("answered", "Nothing to report."),
    );
    const out = await ask(m.openai);
    expect(out.status).toBe("answered");
    expect(runTool).toHaveBeenCalledWith("get_performance", {}, expect.anything());
  });

  it("lets the person's own numbers be repeated back", async () => {
    const m = scriptedModel(
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      final("answered", "At $61.90, cost per lead is above your $50 target."),
    );
    const out = await ask(m.openai, { question: "Is cost per lead under our $50 target?" });
    expect(out.flagged).toEqual([]);
  });

  it("carries earlier turns of the same conversation", async () => {
    const m = scriptedModel(final("answered", "Yes."));
    await ask(m.openai, { history: [{ question: "How did Meta do?", answer: "Meta spent $2,847.32." }] });
    const msgs = inputOf(m.requests[0]);
    expect(msgs.map((x) => x.role)).toEqual(["user", "assistant", "user"]);
    expect(msgs[0].content).toBe("How did Meta do?");
  });
});

describe("calculations within a question", () => {
  it("🔴 tries a refused calculation again after a lookup, never from the cache", async () => {
    // Review, 11 Dec 2026: the same expression refused before the figures were
    // looked up came back refused from the cache after they were.
    const sum = { expression: "2847.32 / 46", unit: "money" };
    const m = scriptedModel(
      toolCall("c1", sum, "calculate"),
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      toolCall("c2", sum, "calculate"),
      final("answered", "Meta spent $2,847.32 for 46 leads."),
    );
    await ask(m.openai);
    expect(runTool.mock.calls.filter((c) => c[0] === "calculate")).toHaveLength(2);
    // A lookup is still made once per distinct call.
    expect(runTool.mock.calls.filter((c) => c[0] === "get_performance")).toHaveLength(1);
  });

  it("hands the calculator every figure returned so far, the question's included", async () => {
    const m = scriptedModel(toolCall("c1", { expression: "1 + 2", unit: "count" }, "calculate"), final("answered", "Done."));
    await ask(m.openai, { question: "What is 12 plus 30?" });
    const ctx = runTool.mock.calls[0][2] as { figures: () => { value: number }[]; cache: Map<string, unknown>; currencies: Set<string> };
    expect(ctx.figures().map((f) => f.value)).toEqual(expect.arrayContaining([12, 30]));
    expect(ctx.cache).toBeInstanceOf(Map);
    expect(ctx.currencies).toBeInstanceOf(Set);
  });
});

describe("🔴 a progress note before the answer", () => {
  /** A final round as newer models send it: a commentary note, then the answer. */
  function withNote(outcome: string, answer: string): Scripted {
    const json = JSON.stringify({ outcome, answer });
    return {
      status: "completed",
      model: "gpt-6.2-sol",
      usage: usage(3000, 400),
      output: [
        reasoning("rs_n"),
        { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Checking Meta's last 30 days." }] },
        { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: json }] },
      ],
      // What the real SDK builds: every message's text joined, the note included.
      output_text: `Checking Meta's last 30 days.${json}`,
    };
  }

  it("reads the final answer, not the note joined to it", async () => {
    const m = scriptedModel(
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      withNote("answered", "Meta spent $2,847.32 for 46 leads."),
    );
    const out = await ask(m.openai);
    expect(out).toMatchObject({ status: "answered", flagged: [], answer: "Meta spent $2,847.32 for 46 leads." });
  });

  it("keeps a correction that arrives after a note", async () => {
    const m = scriptedModel(
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      final("answered", "Meta spent $3,120 for 46 leads."),
      withNote("answered", "Meta spent $2,847.32 for 46 leads."),
    );
    const out = await ask(m.openai);
    expect(out).toMatchObject({ flagged: [], answer: "Meta spent $2,847.32 for 46 leads." });
  });

  it("replays earlier answers as final answers", async () => {
    const m = scriptedModel(final("answered", "Yes."));
    await ask(m.openai, { history: [{ question: "How did Meta do?", answer: "Meta spent $2,847.32." }] });
    expect(inputOf(m.requests[0])[1]).toMatchObject({ type: "message", role: "assistant", phase: "final_answer" });
  });
});

describe("🔴 a call given up on at its timeout", () => {
  it("is costed at its ceiling, never as free, and says it was estimated", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = scriptedModel(new OpenAI.APIConnectionTimeoutError());
    const out = await ask(m.openai);
    expect(out.status).toBe("failed");
    expect(out.calls).toBe(1);
    expect(out.usage.outputTokens).toBe(16_000);
    expect(out.usage.inputTokens).toBeGreaterThan(0);
    expect(out.error).toContain("estimated");
    spy.mockRestore();
  });

  it("keeps the answer it has when the correction round times out, with that call costed", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = scriptedModel(
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      final("answered", "Meta spent $3,120 for 46 leads."),
      new OpenAI.APIConnectionTimeoutError(),
    );
    const out = await ask(m.openai, { tier: "quick" });
    expect(out).toMatchObject({ status: "answered", answer: "Meta spent $3,120 for 46 leads.", calls: 3 });
    expect(out.flagged.map((f) => f.token)).toEqual(["$3,120"]);
    // 120 + 400 from the two replies, and the quick tier's 6,000 ceiling for the lost one.
    expect(out.usage.outputTokens).toBe(6_520);
    spy.mockRestore();
  });
});

describe("🔴 a figure the tools never returned", () => {
  it("asks once for a correction naming it, and keeps the corrected answer", async () => {
    const m = scriptedModel(
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      final("answered", "Meta spent $3,120 for 46 leads."),
      final("answered", "Meta spent $2,847.32 for 46 leads."),
    );
    const out = await ask(m.openai);
    expect(out.flagged).toEqual([]);
    expect(out.answer).toContain("$2,847.32");
    expect(out.calls).toBe(3);
    const correction = inputOf(m.requests[2]).at(-1)!;
    expect(correction.role).toBe("user");
    expect(String(correction.content)).toContain("$3,120");
  });

  it("flags what is still wrong after one correction — never a second one, never hidden", async () => {
    const m = scriptedModel(
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      final("answered", "Meta spent $3,120 for 51 leads."),
      final("answered", "Meta spent $3,120 for 46 leads."),
    );
    const out = await ask(m.openai);
    expect(out.calls).toBe(3);
    expect(out.flagged.map((f) => f.token)).toEqual(["$3,120"]);
    expect(out.flagged[0].nearest).toEqual({ value: 2847.32, label: "Ad spend" });
  });

  it("keeps the first answer when the correction is worse", async () => {
    const m = scriptedModel(
      toolCall("t1", { platform: "meta", period: "last_30_days" }),
      final("answered", "Meta spent $3,120 for 46 leads."),
      final("answered", "Meta spent $3,120 for 51 leads at $70 each."),
    );
    const out = await ask(m.openai);
    expect(out.answer).toBe("Meta spent $3,120 for 46 leads.");
    expect(out.flagged).toHaveLength(1);
  });
});

describe("🔴 a period with no ad data held", () => {
  it("refuses '$0' across the whole answer, even when another lookup had a real $0.00", async () => {
    runTool
      .mockResolvedValueOnce({
        text: "NO META AD DATA IS HELD FOR THIS PERIOD",
        figures: [{ value: 46, kind: "count", label: "Leads" }],
        source: { platform: "meta", platformLabel: "Meta", period: "2026-06", label: "1–30 Jun 2026" },
        isError: false,
        noAdData: true,
      })
      .mockResolvedValueOnce({
        text: "Revenue: $0.00",
        figures: [{ value: 0, kind: "money", label: "Revenue" }],
        source: { platform: "meta", platformLabel: "Meta", period: "last_month", label: "1–30 Nov 2026" },
        isError: false,
      });
    const m = scriptedModel(
      toolCalls(
        { id: "t1", args: { platform: "meta", period: "2026-06" } },
        { id: "t2", args: { platform: "meta", period: "last_month" } },
      ),
      final("answered", "Meta, June 2026: $0 spent."),
      final("answered", "Meta, June 2026: $0 spent."),
    );
    const out = await ask(m.openai, { question: "Did we spend $0 in June?" });
    expect(out.flagged.map((f) => f.token)).toEqual(["$0"]);
  });

  it("flags '$0' even when a small amount elsewhere would round to it", async () => {
    runTool
      .mockResolvedValueOnce({
        text: "NO META AD DATA IS HELD FOR THIS PERIOD",
        figures: [{ value: 46, kind: "count", label: "Leads" }],
        source: { platform: "meta", platformLabel: "Meta", period: "2026-06", label: "1–30 Jun 2026" },
        isError: false,
        noAdData: true,
      })
      .mockResolvedValueOnce({
        text: "Old retargeting (paused): $0.32 spend",
        figures: [{ value: 0.32, kind: "money", label: "Old retargeting spend" }],
        source: { platform: "meta", platformLabel: "Meta", period: "last_30_days", label: "4 Nov – 3 Dec 2026" },
        isError: false,
      });
    const m = scriptedModel(
      toolCalls(
        { id: "t1", args: { platform: "meta", period: "2026-06" } },
        { id: "t2", args: { platform: "meta", period: "last_30_days" } },
      ),
      final("answered", "Meta spent $0 in June 2026."),
      final("answered", "Meta spent $0 in June 2026."),
    );
    const out = await ask(m.openai);
    expect(out.flagged.map((f) => f.token)).toEqual(["$0"]);
  });
});

describe("every way it can go wrong ends in a status, never a throw", () => {
  it("can't answer", async () => {
    const m = scriptedModel(final("cannot_answer", "Ad-level figures aren't available here; see the Ads tab."));
    expect(await ask(m.openai)).toMatchObject({ status: "cannot_answer", calls: 1 });
  });

  it("needs one more detail", async () => {
    const m = scriptedModel(final("clarify", "Which month do you mean?"));
    expect(await ask(m.openai)).toMatchObject({ status: "clarify" });
  });

  it("a refusal", async () => {
    const m = scriptedModel({
      ...final("answered", "x"),
      output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] }],
      output_text: "",
    });
    expect(await ask(m.openai)).toMatchObject({ status: "refused", answer: "" });
  });

  it("a reply stopped by OpenAI's content filter", async () => {
    const m = scriptedModel({ ...final("answered", "x"), status: "incomplete", incomplete_details: { reason: "content_filter" } });
    expect(await ask(m.openai)).toMatchObject({ status: "refused" });
  });

  it("a reply OpenAI reports as failed", async () => {
    const m = scriptedModel({ ...final("answered", "x"), status: "failed", error: { message: "server_error" } });
    expect(await ask(m.openai)).toMatchObject({ status: "failed", error: "server_error" });
  });

  it("an error that isn't worth retrying", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = scriptedModel(new Error("socket hang up"));
    const out = await ask(m.openai);
    expect(out).toMatchObject({ status: "failed", answer: "", calls: 0 });
    expect(out.error).toContain("socket hang up");
    expect(m.create).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("a busy API: tried once more, then answered", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = scriptedModel(busy(), final("answered", "Nothing to report."));
    const out = await ask(m.openai);
    expect(out).toMatchObject({ status: "answered", calls: 1 });
    expect(m.create).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it("a busy API twice: failed, and not tried a third time", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = scriptedModel(busy(), busy(), final("answered", "never reached"));
    const out = await ask(m.openai);
    expect(out).toMatchObject({ status: "failed" });
    expect(m.create).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it("running out of room", async () => {
    const m = scriptedModel({ ...final("answered", "x"), status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    expect(await ask(m.openai)).toMatchObject({ status: "failed", error: "ran out of room" });
  });

  it("an answer it cannot read", async () => {
    const m = scriptedModel({
      ...final("answered", "x"),
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "not json" }] }],
      output_text: "not json",
    });
    expect(await ask(m.openai)).toMatchObject({ status: "failed", error: "no readable answer" });
  });

  it("a model that never stops looking things up", async () => {
    const m = scriptedModel(
      ...Array.from({ length: 8 }, (_, i) => toolCall(`t${i}`, { platform: "meta", period: `2026-0${i + 1}` })),
    );
    const out = await ask(m.openai);
    expect(out).toMatchObject({ status: "failed", error: "too many rounds", calls: 8, failure: "unfinished" });
  });
});

describe("why a question didn't go through, for the reader", () => {
  const apiError = (status: number, error?: Record<string, unknown>) =>
    new OpenAI.APIError(status, error, "error", new Headers());

  it.each([
    ["a key OpenAI turned down", apiError(401, { message: "Incorrect API key provided", code: "invalid_api_key" }), "key"],
    ["a key without access", apiError(403, { message: "Project does not have access" }), "key"],
    ["a model the key can't use", apiError(404, { message: "The model does not exist", code: "model_not_found" }), "model"],
    ["an account out of credit", apiError(429, { message: "You exceeded your current quota", code: "insufficient_quota" }), "credit"],
    ["a request too big to take", apiError(400, { message: "Your input exceeds the context window" }), "unfinished"],
    ["a connection that dropped", new Error("socket hang up"), "service"],
  ] as const)("%s — not tried again, and no call made", async (_name, err, failure) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = scriptedModel(err, final("answered", "never reached"));
    const out = await ask(m.openai);
    expect(out).toMatchObject({ status: "failed", answer: "", calls: 0, failure });
    expect(m.create).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("a rate limit, twice", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const limited = () => apiError(429, { message: "Rate limit reached", code: "rate_limit_exceeded" });
    const m = scriptedModel(limited(), limited());
    expect(await ask(m.openai)).toMatchObject({ status: "failed", failure: "busy", calls: 0 });
    expect(m.create).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it("OpenAI's own trouble: a server error twice, or a reply it reports as failed", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await ask(scriptedModel(busy(), busy()).openai)).toMatchObject({ status: "failed", failure: "service" });
    const failed = scriptedModel({ ...final("answered", "x"), status: "failed", error: { message: "server_error" } });
    expect(await ask(failed.openai)).toMatchObject({ status: "failed", failure: "service" });
    spy.mockRestore();
  });

  it("a call given up on at its timeout: too slow, and a call is counted", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await ask(scriptedModel(new OpenAI.APIConnectionTimeoutError()).openai);
    expect(out).toMatchObject({ status: "failed", failure: "slow", calls: 1 });
    spy.mockRestore();
  });

  it("an answer it couldn't finish or read", async () => {
    const room = scriptedModel({ ...final("answered", "x"), status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    expect(await ask(room.openai)).toMatchObject({ status: "failed", failure: "unfinished" });
    const unreadable = scriptedModel({
      ...final("answered", "x"),
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "not json" }] }],
      output_text: "not json",
    });
    expect(await ask(unreadable.openai)).toMatchObject({ status: "failed", failure: "unfinished" });
  });

  it("names no failure for anything that did go through", async () => {
    expect((await ask(scriptedModel(final("answered", "Nothing to report.")).openai)).failure).toBeNull();
    expect((await ask(scriptedModel(final("cannot_answer", "We don't hold that.")).openai)).failure).toBeNull();
    const filtered = scriptedModel({ ...final("answered", "x"), status: "incomplete", incomplete_details: { reason: "content_filter" } });
    expect(await ask(filtered.openai)).toMatchObject({ status: "refused", failure: null });
  });
});
