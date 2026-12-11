import OpenAI from "openai";
import type {
  FunctionTool,
  Response as OpenAIResponse,
  ResponseFormatTextJSONSchemaConfig,
  ResponseFunctionToolCall,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import { z } from "zod";
import type { Client } from "@/db/schema";
import type { AdPlatform } from "@/lib/platforms";
import type { AllowedFigure } from "../brief";
import { verifyFigures } from "../verify";
import { NO_USAGE, addUsage, type TokenUsage } from "../usage";
import { askModels, createOpenAI, usageOfResponse } from "../openai";
import { askSystemPrompt } from "./prompt";
import { TOOL_CALCULATE, askTools, figuresInText, isZeroMoney, runTool, type ToolContext, type ToolResult } from "./tools";
import type { AskFailure, AskFlag, AskSource, AskStatus, AskTier } from "./shared";

/**
 * One question, answered: the model looks up what it needs through the tools,
 * writes an answer, and every number in it is checked against what the tools
 * returned. On OpenAI's Responses API — the API OpenAI's current models need
 * for function calling.
 *
 * ── What the check does with a figure it cannot trace ──────────────────
 *
 * One correction round, naming the figures — the same rule as the written
 * summary — and the cleaner of the two answers is kept. Whatever is still
 * unmatched is FLAGGED to the reader beside the answer, never silently shown.
 * Ask is read by the agency's own team, so a flag (not a block) is the right
 * strength here; nothing Ask writes reaches a client.
 *
 * ── Nothing kept at OpenAI ─────────────────────────────────────────────
 *
 * `store: false`: the conversation is sent whole on each round instead of
 * being kept on OpenAI's side between calls. The model's reasoning comes back
 * encrypted (`reasoning.encrypted_content`) and is passed back as it came, so
 * a later round keeps the reasoning behind its own tool calls.
 *
 * Never throws. Every way it can go wrong becomes a status the route records
 * as "not counted".
 */

/** Lookups, a calculation, the answer and one correction — with room for a second lookup. */
const MAX_ROUNDS = 8;

/** Stop starting new model calls after this long, so the route finishes inside its own limit. */
const DEADLINE_MS = 100_000;
/** No correction round once this much time has gone. */
const CORRECTION_CUTOFF_MS = 60_000;
/** The longest one model call may take. */
const CALL_TIMEOUT_MS = 50_000;
/** One retry of a busy or failed call, only while a whole second call still fits. */
const RETRY_WITHIN_MS = 40_000;

/** Errors worth one more try: rate limits and the server's own failures — never an empty account. */
function retryable(err: unknown): boolean {
  if (!(err instanceof OpenAI.APIError)) return false;
  if (err.code === "insufficient_quota") return false;
  const status = err.status ?? 0;
  return status === 429 || (status >= 500 && status < 600);
}

/**
 * Why a call failed, as the page words it (`FAILURE_REASON`). By status, not
 * by error class: the SDK picks the class from the status, and a bare
 * `APIError` with a status means the same thing.
 */
export function failureOf(err: unknown): AskFailure {
  // Before the connection check: a timeout is a kind of connection error.
  if (err instanceof OpenAI.APIConnectionTimeoutError) return "slow";
  if (!(err instanceof OpenAI.APIError)) return "service";
  const status = err.status ?? 0;
  if (status === 401 || status === 403) return "key";
  if (status === 404) return "model";
  if (status === 429) return err.code === "insufficient_quota" ? "credit" : "busy";
  // The request itself was refused — most often, more than the model could take in.
  if (status === 400 || status === 413 || status === 422) return "unfinished";
  return "service";
}

const ANSWER_FORMAT: ResponseFormatTextJSONSchemaConfig = {
  type: "json_schema",
  name: "ask_answer",
  strict: true,
  schema: {
    type: "object",
    properties: {
      outcome: { type: "string", enum: ["answered", "cannot_answer", "clarify"] },
      answer: {
        type: "string",
        description:
          "The reply, in the language of the question. Short bullets, **bold** for a key figure and one small table are allowed; no headings, no links, no sign-off.",
      },
    },
    required: ["outcome", "answer"],
    additionalProperties: false,
  },
};

const Answer = z.object({
  outcome: z.enum(["answered", "cannot_answer", "clarify"]),
  answer: z.string(),
});

export interface AskTurn {
  question: string;
  answer: string;
}

export interface AskEngineResult {
  status: AskStatus;
  answer: string;
  flagged: AskFlag[];
  sources: AskSource[];
  usage: TokenUsage;
  calls: number;
  /** What the API said served the last call. */
  servedModel: string | null;
  /** For the ledger only — never shown to the reader as is. */
  error: string | null;
  /** Why it failed, for the reader (`FAILURE_REASON`) — set only when `status` is "failed". */
  failure: AskFailure | null;
}

/**
 * Previous turns of the same conversation, oldest first, kept short. Each
 * earlier answer is replayed as the final answer it was — OpenAI's guidance
 * is to keep an assistant message's phase when history is resent, or the
 * model may stop early.
 */
function historyMessages(history: readonly AskTurn[]): ResponseInputItem[] {
  return history.slice(-3).flatMap((t) => [
    { role: "user" as const, content: t.question },
    {
      type: "message" as const,
      role: "assistant" as const,
      phase: "final_answer" as const,
      content: JSON.stringify({ outcome: "answered", answer: t.answer.slice(0, 1500) }),
    },
  ]);
}

/**
 * The answer's text: the last message that is not commentary.
 *
 * 🔴 Not the SDK's `output_text`, which joins EVERY message — a
 * "commentary" progress note included ("Checking Meta…") — so a reply with a
 * note before its JSON answer would never parse, and a good, paid-for answer
 * would be thrown away as unreadable. `output_text` is only the fallback when
 * no other message has text.
 */
function outputText(response: OpenAIResponse): string | null {
  for (let i = response.output.length - 1; i >= 0; i--) {
    const item = response.output[i];
    if (item.type !== "message" || item.phase === "commentary") continue;
    const text = item.content
      .map((c) => (c.type === "output_text" ? c.text : ""))
      .join("");
    if (text.trim()) return text;
  }
  return typeof response.output_text === "string" && response.output_text.trim() ? response.output_text : null;
}

function refused(response: OpenAIResponse): boolean {
  return response.output.some(
    (item) => item.type === "message" && item.content.some((c) => c.type === "refusal"),
  );
}

function readAnswer(text: string | null): z.infer<typeof Answer> | null {
  if (!text) return null;
  try {
    const parsed = Answer.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function describe(err: unknown): string {
  if (err instanceof OpenAI.APIError) return `OpenAI ${err.status ?? "error"}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export async function answerQuestion(opts: {
  client: Client;
  platforms: readonly AdPlatform[];
  question: string;
  history?: readonly AskTurn[];
  tier: AskTier;
  now?: Date;
  /** The model to ask — the route passes the one it reserved under. Default: the tier's. */
  model?: string;
  /** For tests. Made per call otherwise, sized to the route's limit. */
  openai?: OpenAI;
}): Promise<AskEngineResult> {
  const started = Date.now();
  const now = opts.now ?? new Date();
  const model = opts.model ?? askModels()[opts.tier];
  /*
   * 🔴 No SDK retries. The SDK re-sends a timed-out call with the same
   * timeout and waits out a 429's retry-after with no upper bound, so one
   * "call" could run past the route's maxDuration — and a killed function
   * leaves its ledger row unfinished. The one retry this needs is done below,
   * where it can be bounded by the time actually left.
   */
  const openai = opts.openai ?? createOpenAI({ timeoutMs: CALL_TIMEOUT_MS, maxRetries: 0 });
  let retried = false;

  // Figures the person wrote are theirs to have repeated back.
  const allowed: AllowedFigure[] = figuresInText(opts.question, { label: "the question" });
  const ctx: ToolContext = {
    client: opts.client,
    platforms: opts.platforms,
    now,
    // The calculator may use any figure returned so far — and nothing else.
    figures: () => allowed,
    cache: new Map(),
    currencies: new Set(),
  };
  const tools: FunctionTool[] = askTools(opts.platforms).map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    // Arguments always match the schema: a platform from the list, a period string, an enum.
    strict: true,
  }));
  const instructions = askSystemPrompt({
    clientName: opts.client.name,
    timezone: opts.client.timezone,
    platforms: opts.platforms,
    now,
    tier: opts.tier,
  });

  const input: ResponseInputItem[] = [
    ...historyMessages(opts.history ?? []),
    { role: "user", content: opts.question },
  ];
  const maxOutput = opts.tier === "full" ? 16_000 : 6_000;

  const sources: AskSource[] = [];
  const seenSources = new Set<string>();
  // One lookup per distinct call, even when the model asks twice.
  const results = new Map<string, Promise<ToolResult>>();

  // Set once any lookup was for a period with no ad data held: see the check below.
  let noAdData = false;
  let usage: TokenUsage = { ...NO_USAGE };
  let calls = 0;
  let servedModel: string | null = null;
  let best: { status: AskStatus; answer: string; flagged: AskFlag[] } | null = null;
  let corrected = false;

  /*
   * A call this side gave up on at its timeout may still run at OpenAI, and
   * still be billed. Costed at its ceiling — the prompt as sent and the most
   * output it could have made — rather than as free, so the ledger never
   * under-reports what the slowest calls cost. Returns a note for the row.
   */
  const chargeAbandoned = (err: unknown): string => {
    if (!(err instanceof OpenAI.APIConnectionTimeoutError)) return "";
    calls++;
    usage = addUsage(usage, {
      inputTokens: Math.ceil((instructions.length + JSON.stringify(input).length + JSON.stringify(tools).length) / 3),
      outputTokens: maxOutput,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    return " (timed out: its cost is estimated at the most it could be)";
  };

  const finish = (
    status: AskStatus,
    answer: string,
    flagged: AskFlag[],
    error: string | null,
    failure: AskFailure | null = null,
  ): AskEngineResult => ({
    status,
    answer,
    flagged,
    sources,
    usage,
    calls,
    servedModel,
    error,
    failure: status === "failed" ? (failure ?? "service") : null,
  });

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const elapsed = Date.now() - started;
    if (elapsed > DEADLINE_MS) {
      return best
        ? finish(best.status, best.answer, best.flagged, null)
        : finish("failed", "", [], "ran out of time", "slow");
    }

    const call = () =>
      openai.responses.create(
        {
          model,
          instructions,
          input,
          tools,
          parallel_tool_calls: true,
          text: { format: ANSWER_FORMAT },
          /*
           * Reasoning on both tiers: with tools and a JSON answer format, a
           * model that does not reason may skip the lookup the answer needs.
           * Effort is what keeps quick answers quick and cheap.
           */
          reasoning: { effort: opts.tier === "full" ? "medium" : "low" },
          // Reasoning counts toward this too.
          max_output_tokens: maxOutput,
          store: false,
          include: ["reasoning.encrypted_content"],
          // The same client's questions share their stable start, for the cache.
          prompt_cache_key: `ask-${opts.client.id}`,
        },
        {
          timeout: Math.max(5_000, Math.min(CALL_TIMEOUT_MS, DEADLINE_MS + 20_000 - (Date.now() - started))),
          maxRetries: 0,
        },
      );

    let response: OpenAIResponse;
    try {
      response = await call();
    } catch (err) {
      if (!retried && retryable(err) && Date.now() - started < RETRY_WITHIN_MS) {
        retried = true;
        console.error("[ask] model call failed, trying once more:", describe(err));
        await new Promise((r) => setTimeout(r, 1_500));
        try {
          response = await call();
        } catch (again) {
          console.error("[ask] model call failed again:", again);
          const note = chargeAbandoned(again);
          return best
            ? finish(best.status, best.answer, best.flagged, describe(again) + note)
            : finish("failed", "", [], describe(again) + note, failureOf(again));
        }
      } else {
        console.error("[ask] model call failed:", err);
        const note = chargeAbandoned(err);
        return best
          ? finish(best.status, best.answer, best.flagged, describe(err) + note)
          : finish("failed", "", [], describe(err) + note, failureOf(err));
      }
    }

    calls++;
    usage = addUsage(usage, usageOfResponse(response));
    servedModel = response.model ?? model;

    if (response.status === "failed") {
      const error = response.error?.message ?? "the model reported a failure";
      return best ? finish(best.status, best.answer, best.flagged, error) : finish("failed", "", [], error, "service");
    }
    if (response.status === "incomplete") {
      const reason = response.incomplete_details?.reason;
      if (best) return finish(best.status, best.answer, best.flagged, null);
      return reason === "content_filter"
        ? finish("refused", "", [], "content filter")
        : finish("failed", "", [], "ran out of room", "unfinished");
    }
    if (refused(response)) {
      return best ? finish(best.status, best.answer, best.flagged, null) : finish("refused", "", [], "refusal");
    }

    const uses = response.output.filter(
      (item): item is ResponseFunctionToolCall => item.type === "function_call",
    );
    if (uses.length > 0) {
      const answered = await Promise.all(
        uses.map(async (use) => {
          let args: unknown = {};
          try {
            args = JSON.parse(use.arguments || "{}");
          } catch {
            // A malformed call gets the tool's own "give a platform" reply.
          }
          /*
           * One lookup per distinct call — except a calculation, whose answer
           * depends on the figures returned so far: one refused before a
           * lookup must be tried again after it.
           */
          const key = `${use.name}:${JSON.stringify(args)}`;
          const result =
            use.name === TOOL_CALCULATE
              ? await runTool(use.name, args, ctx)
              : await (results.get(key) ?? results.set(key, runTool(use.name, args, ctx)).get(key)!);
          allowed.push(...result.figures);
          if (result.noAdData) noAdData = true;
          if (result.source) {
            const id = `${result.source.platform}:${result.source.period}`;
            if (!seenSources.has(id)) {
              seenSources.add(id);
              sources.push(result.source);
            }
          }
          return {
            type: "function_call_output" as const,
            call_id: use.call_id,
            output: result.isError ? `ERROR: ${result.text}` : result.text,
          };
        }),
      );
      // Everything the model produced, its encrypted reasoning included, then the results.
      input.push(...(response.output as unknown as ResponseInputItem[]), ...answered);
      continue;
    }

    const parsed = readAnswer(outputText(response));
    if (!parsed) {
      return best
        ? finish(best.status, best.answer, best.flagged, null)
        : finish("failed", "", [], "no readable answer", "unfinished");
    }

    /*
     * 🔴 A period with no ad data held makes "$0" a claim nobody can back:
     * refused across the whole answer, so another lookup's real $0.00 — or a
     * "$0" in the question — cannot let it back in.
     */
    const check = verifyFigures(parsed.answer, noAdData ? allowed.filter((f) => !isZeroMoney(f)) : allowed);
    const issues = [...check.issues];
    if (noAdData) {
      /*
       * Rounding lets "$0" match any money figure under $0.50 ("$0.32 spend"
       * on a paused campaign elsewhere in the answer), so a written zero is
       * flagged directly, not only by leaving zero off the list.
       */
      for (const zero of verifyFigures(parsed.answer, []).issues) {
        if (zero.kind === "money" && zero.value === 0 && !issues.some((i) => i.token === zero.token)) {
          issues.push(zero);
        }
      }
    }
    const flagged: AskFlag[] = issues.map((i) => ({ token: i.token, nearest: i.nearest }));
    const attempt = { status: parsed.outcome as AskStatus, answer: parsed.answer.trim(), flagged };

    // Keep whichever attempt is cleaner — a correction that gets worse is not better for being later.
    if (!best || attempt.flagged.length <= best.flagged.length) best = attempt;

    const canCorrect =
      !corrected &&
      attempt.flagged.length > 0 &&
      round < MAX_ROUNDS - 1 &&
      Date.now() - started < CORRECTION_CUTOFF_MS;
    if (!canCorrect) return finish(best.status, best.answer, best.flagged, null);

    corrected = true;
    input.push(...(response.output as unknown as ResponseInputItem[]));
    input.push({
      role: "user",
      content: `These figures in your answer do not appear in the tool results: ${attempt.flagged
        .map((f) => f.token)
        .join(", ")}. Rewrite the answer using only figures the tools returned; work out any sum, difference, average or percentage with calculate. If a sentence needs a number you cannot get that way, drop the sentence.`,
    });
  }

  return best
    ? finish(best.status, best.answer, best.flagged, null)
    : finish("failed", "", [], "too many rounds", "unfinished");
}
