import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { agencyGuard, getSessionUser } from "@/lib/auth";
import { getClientForSession } from "@/lib/clients";
import { rateLimit } from "@/lib/rate-limit";
import { connectedAdPlatforms } from "@/lib/dashboard/platform";
import { AD_PLATFORMS } from "@/lib/platforms";
import { askAllowedForClient } from "@/lib/ai/access";
import { askModels, openaiConfigured } from "@/lib/ai/openai";
import { finishUsage, readAllowance, reserveAsk } from "@/lib/ai/ledger";
import { answerQuestion } from "@/lib/ai/ask/engine";
import { scrubQuestion } from "@/lib/ai/ask/scrub";
import { listAnswers, saveAnswer, threadTurns, toView } from "@/lib/ai/ask/store";
import { FAILURE_REASON, MAX_QUESTION_CHARS } from "@/lib/ai/ask/shared";

/**
 * "Ask about [client]" — a question about one client, answered from its
 * figures.
 *
 * Staff only, at every layer. `ask` is not in `CLIENT_RESOURCES`, so a client
 * login is refused at the edge before this runs, and `agencyGuard` refuses
 * again here with the role re-read from the database. Read-only platform
 * roles get no session on a POST, so they cannot spend answers either.
 *
 * 🔴 Then the pilot: `askAllowedForClient` — Growth Guild's own clients only,
 * keyed on the CLIENT's agency. Anyone else gets the same 404 as a client that
 * does not exist, so the feature cannot be discovered from outside the pilot.
 *
 * The order after that is the safety property: reserve a place in the ledger
 * (fail closed), call the model with nothing held open, finish the row, store
 * the answer. A question nobody can count is not asked.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** The engine stops starting model calls at 100 s; this leaves room to finish the row. */
export const maxDuration = 150;

/** A burst guard on top of the daily limit, per instance. Not a quota. */
const BURST_LIMIT = 6;
const BURST_WINDOW_MS = 60_000;

/** A thread id is one this route handed out. Shape only — it is scoped to the client when read. */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AskSchema = z
  .object({
    question: z.string().trim().min(1).max(MAX_QUESTION_CHARS),
    threadId: z.string().regex(THREAD_ID).nullish(),
  })
  .strict();

async function loadClient(slug: string) {
  const session = await getSessionUser();
  const client = await getClientForSession(session, slug);
  if (!client || !askAllowedForClient(client)) return null;
  return { client, session };
}

export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ slug: string }> },
) {
  const denied = await agencyGuard();
  if (denied) return denied;

  const { slug } = await ctx.params;
  const found = await loadClient(slug);
  if (!found) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { client, session } = found;

  try {
    const [allowance, rows] = await Promise.all([
      readAllowance(client.agencyId, client.id),
      listAnswers(client.id),
    ]);
    return NextResponse.json({
      configured: openaiConfigured(),
      allowance,
      answers: rows.map((r) => toView(r, session?.userId ?? null)),
    });
  } catch (err) {
    console.error("[ask] history unavailable:", err);
    return NextResponse.json({ error: "Ask isn't available right now." }, { status: 503 });
  }
}

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ slug: string }> },
) {
  const denied = await agencyGuard();
  if (denied) return denied;

  const { slug } = await ctx.params;
  const found = await loadClient(slug);
  if (!found) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { client, session } = found;

  if (!openaiConfigured()) {
    return NextResponse.json(
      { error: "Ask isn't switched on yet: the AI key is not set. Every figure on the dashboard is unaffected." },
      { status: 503 },
    );
  }

  const parsed = AskSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: `Write a question of up to ${MAX_QUESTION_CHARS} characters.` },
      { status: 400 },
    );
  }

  /*
   * `.ok` — `rateLimit` returns an object, which is always truthy. This is a
   * burst guard only; the real limits are counted in the ledger below.
   */
  const burst = rateLimit(`ask:${client.id}`, BURST_LIMIT, BURST_WINDOW_MS);
  if (!burst.ok) {
    return NextResponse.json(
      { error: "That's a lot of questions at once. Wait a moment and ask again." },
      { status: 429, headers: { "Retry-After": String(Math.ceil(burst.retryAfterMs / 1000)) } },
    );
  }

  const { text: question } = scrubQuestion(parsed.data.question);
  if (!question || question.replace(/\[(email|phone) removed\]/g, "").trim() === "") {
    return NextResponse.json({ error: "Ask about the client's figures, not a person." }, { status: 400 });
  }

  const connected = await connectedAdPlatforms(client.id);
  const platforms = AD_PLATFORMS.filter((p) => connected[p]);
  if (platforms.length === 0) {
    return NextResponse.json(
      { error: "This client has no ad account connected yet, so there are no figures to answer from." },
      { status: 422 },
    );
  }

  const actor = session?.userId ?? null;
  // Read once, so the reserved row, the call and the finished row name the same models.
  const models = askModels();
  let reserved;
  try {
    reserved = await reserveAsk({
      agencyId: client.agencyId,
      clientId: client.id,
      actor,
      models,
    });
  } catch (err) {
    // 🔴 Fail closed: an allowance that cannot be counted is not an allowance.
    console.error("[ask] could not reserve:", err);
    return NextResponse.json({ error: "Ask isn't available right now." }, { status: 503 });
  }

  if (!reserved.ok) {
    const resetsIn = Math.max(
      1,
      Math.ceil((Date.parse(reserved.allowance.dayResetsAt) - Date.now()) / 1000),
    );
    return NextResponse.json(
      {
        error: `That's today's ${reserved.allowance.dailyCap} questions about this client. Ask again after midnight UTC.`,
        allowance: reserved.allowance,
      },
      { status: 429, headers: { "Retry-After": String(resetsIn) } },
    );
  }

  const { usageId, tier } = reserved.reservation;
  const requestedThread = parsed.data.threadId ?? null;
  const threadId = requestedThread ?? randomUUID();
  const started = Date.now();

  const history = requestedThread
    ? await threadTurns(client.id, requestedThread).catch(() => [])
    : [];

  const result = await answerQuestion({ client, platforms, question, history, tier, model: models[tier] });
  const counted = tier === "full" && result.status === "answered";
  // A failure has no answer of its own: its reason, in plain words, goes in the answer's place.
  const answer = result.status === "failed" ? FAILURE_REASON[result.failure ?? "service"] : result.answer;

  try {
    await finishUsage(usageId, {
      status: result.status,
      counted,
      model: models[tier],
      servedModel: result.servedModel,
      calls: result.calls,
      usage: result.usage,
      durationMs: Date.now() - started,
      error: result.error,
    });
  } catch (err) {
    // The row stays 'started': it counts toward today, never toward the month.
    console.error("[ask] could not finish the usage row:", err);
  }

  const allowance = await readAllowance(client.agencyId, client.id).catch(
    () => reserved.reservation.allowance,
  );

  try {
    const row = await saveAnswer({
      clientId: client.id,
      agencyId: client.agencyId,
      usageId,
      threadId,
      actor,
      question,
      answer,
      status: result.status,
      tier,
      counted,
      flagged: result.flagged,
      sources: result.sources,
    });
    return NextResponse.json({ answer: toView(row, actor), allowance });
  } catch (err) {
    /*
     * The answer was paid for and checked; losing it over the history write
     * would waste it. Shown once, not kept.
     */
    console.error("[ask] could not save the answer:", err);
    return NextResponse.json({
      answer: {
        id: usageId,
        threadId,
        createdAt: new Date().toISOString(),
        question,
        answer,
        status: result.status,
        tier,
        counted,
        flagged: result.flagged,
        sources: result.sources,
        askedBy: "You",
      },
      allowance,
      warning: "This answer couldn't be saved to the history.",
    });
  }
}
