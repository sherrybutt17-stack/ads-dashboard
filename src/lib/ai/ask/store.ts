import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { askAnswers, type AskAnswerRow } from "@/db/schema";
import type { AskTurn } from "./engine";
import type { AskAnswerView, AskFlag, AskSource, AskStatus, AskTier } from "./shared";

/**
 * Ask's question-and-answer history: written once per question, read by the
 * page and by a follow-up that continues a conversation.
 */

const STATUSES: readonly AskStatus[] = ["answered", "cannot_answer", "clarify", "refused", "failed"];

function asFlags(value: unknown): AskFlag[] {
  return Array.isArray(value) ? (value as AskFlag[]) : [];
}

function asSources(value: unknown): AskSource[] {
  return Array.isArray(value) ? (value as AskSource[]) : [];
}

export function toView(row: AskAnswerRow, viewer: string | null): AskAnswerView {
  return {
    id: row.id,
    threadId: row.threadId,
    createdAt: row.createdAt.toISOString(),
    question: row.question,
    answer: row.answer,
    status: (STATUSES as readonly string[]).includes(row.status) ? (row.status as AskStatus) : "failed",
    tier: row.tier === "quick" ? "quick" : "full",
    counted: row.counted,
    flagged: asFlags(row.flagged),
    sources: asSources(row.sources),
    askedBy: row.actor && viewer && row.actor === viewer ? "You" : null,
  };
}

export async function saveAnswer(entry: {
  clientId: string;
  agencyId: string;
  usageId: string | null;
  threadId: string;
  actor: string | null;
  question: string;
  answer: string;
  status: AskStatus;
  tier: AskTier;
  counted: boolean;
  flagged: AskFlag[];
  sources: AskSource[];
}): Promise<AskAnswerRow> {
  const [row] = await db
    .insert(askAnswers)
    .values({
      clientId: entry.clientId,
      agencyId: entry.agencyId,
      usageId: entry.usageId,
      threadId: entry.threadId,
      actor: entry.actor,
      question: entry.question,
      answer: entry.answer,
      status: entry.status,
      tier: entry.tier,
      counted: entry.counted,
      flagged: entry.flagged.length ? entry.flagged : null,
      sources: entry.sources.length ? entry.sources : null,
    })
    .returning();
  return row;
}

/** The newest questions about one client, newest first. */
export async function listAnswers(clientId: string, limit = 30): Promise<AskAnswerRow[]> {
  return db
    .select()
    .from(askAnswers)
    .where(eq(askAnswers.clientId, clientId))
    .orderBy(desc(askAnswers.createdAt))
    .limit(limit);
}

/**
 * The earlier turns of one conversation, oldest first.
 *
 * Scoped to the client as well as the thread: a thread id comes from the
 * browser, and one from another client's conversation must bring nothing
 * with it. Only real answers are carried — a failed or "can't answer" turn
 * gives the model nothing to build on.
 */
export async function threadTurns(clientId: string, threadId: string): Promise<AskTurn[]> {
  /*
   * The NEWEST turns, put back in order. The engine keeps the last three, so
   * reading the oldest twenty would hand a long conversation its stale start
   * instead of what was just asked.
   */
  const rows = await db
    .select({ question: askAnswers.question, answer: askAnswers.answer, status: askAnswers.status })
    .from(askAnswers)
    .where(and(eq(askAnswers.clientId, clientId), eq(askAnswers.threadId, threadId)))
    .orderBy(desc(askAnswers.createdAt))
    .limit(20);
  return rows
    .reverse()
    .filter((r) => r.status === "answered" || r.status === "clarify")
    .map((r) => ({ question: r.question, answer: r.answer }));
}
