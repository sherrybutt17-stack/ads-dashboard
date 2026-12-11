import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import type { Client } from "@/db/schema";
import type { SessionPayload } from "@/lib/session";
import type { AskAllowanceView } from "@/lib/ai/ask/shared";

/**
 * "Ask about [client]" — the API.
 *
 * The order of the gates is the safety property, so each test asserts what
 * did NOT run as much as the status: a refused request must reach neither the
 * ledger nor the model.
 *
 * Faked: the session, the tenant lookup, the connected platforms, the ledger,
 * the model loop and the history store. The pilot gate, the question scrubber
 * and the rate limiter are the real ones.
 */

vi.mock("@/db", () => ({
  get db() {
    throw new Error("route tests do not reach the database");
  },
}));

const GG = "00000000-0000-0000-0000-000000000001";
const REFLEXION = "bbbbbbbb-0000-0000-0000-000000000002";

const state = vi.hoisted(() => ({
  denied: null as unknown,
  session: { userId: "user-1", agencyId: "00000000-0000-0000-0000-000000000001", role: "superadmin", slugs: [] } as SessionPayload,
}));
vi.mock("@/lib/auth", () => ({
  agencyGuard: async () => state.denied,
  getSessionUser: async () => state.session,
}));

let clientSeq = 0;
const makeClient = (agencyId: string) =>
  ({
    id: `11111111-1111-1111-1111-${String(++clientSeq).padStart(12, "0")}`,
    slug: "acme",
    name: "Acme Aesthetics",
    timezone: "America/Chicago",
    agencyId,
  }) as Client;
let CLIENT = makeClient(GG);
const getClientForSession = vi.fn(async (): Promise<Client | null> => CLIENT);
vi.mock("@/lib/clients", () => ({
  getClientForSession: (...args: unknown[]) => getClientForSession(...(args as [])),
}));

const connected = vi.fn(async () => ({ meta: true, google: false, tiktok: true }));
vi.mock("@/lib/dashboard/platform", () => ({
  connectedAdPlatforms: () => connected(),
}));

const allowance = (over: Partial<AskAllowanceView> = {}): AskAllowanceView => ({
  pool: 500,
  agencyUsed: 3,
  clientUsed: 1,
  clientCap: 300,
  todayUsed: 1,
  dailyCap: 40,
  nextTier: "full",
  resetsAt: "2027-01-01T00:00:00.000Z",
  dayResetsAt: "2026-12-05T00:00:00.000Z",
  ...over,
});

const reserveAsk = vi.fn();
const finishUsage = vi.fn(async () => {});
const readAllowance = vi.fn(async () => allowance());
vi.mock("@/lib/ai/ledger", () => ({
  reserveAsk: (...a: unknown[]) => reserveAsk(...a),
  finishUsage: (...a: unknown[]) => finishUsage(...(a as [])),
  readAllowance: (...a: unknown[]) => readAllowance(...(a as [])),
}));

const answerQuestion = vi.fn();
vi.mock("@/lib/ai/ask/engine", () => ({
  answerQuestion: (...a: unknown[]) => answerQuestion(...a),
}));

const saveAnswer = vi.fn();
const listAnswers = vi.fn(async () => []);
const threadTurns = vi.fn(async () => [{ question: "Earlier?", answer: "Earlier." }]);
vi.mock("@/lib/ai/ask/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ai/ask/store")>();
  return {
    toView: real.toView,
    saveAnswer: (...a: unknown[]) => saveAnswer(...a),
    listAnswers: (...a: unknown[]) => listAnswers(...(a as [])),
    threadTurns: (...a: unknown[]) => threadTurns(...(a as [])),
  };
});

const route = await import("./route");

const ctx = { params: Promise.resolve({ slug: "acme" }) };
const post = (body: unknown) =>
  route.POST(
    new NextRequest("http://localhost/api/c/acme/ask", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    ctx,
  );
const get = () => route.GET(new NextRequest("http://localhost/api/c/acme/ask"), ctx);

const THREAD = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";

function answered(over: Record<string, unknown> = {}) {
  return {
    status: "answered",
    answer: "Meta spent $2,847.32.",
    flagged: [],
    sources: [{ platform: "meta", platformLabel: "Meta", period: "last_30_days", label: "4 Nov – 3 Dec 2026" }],
    usage: { inputTokens: 4500, outputTokens: 520, cacheReadTokens: 0, cacheWriteTokens: 0 },
    calls: 2,
    servedModel: "gpt-6.2-sol",
    error: null,
    failure: null,
    ...over,
  };
}

beforeEach(() => {
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  state.denied = null;
  CLIENT = makeClient(GG); // a fresh id per test keeps the burst limiter out of it
  getClientForSession.mockClear();
  connected.mockClear();
  reserveAsk.mockReset();
  reserveAsk.mockResolvedValue({ ok: true, reservation: { usageId: "u-1", tier: "full", allowance: allowance() } });
  finishUsage.mockClear();
  readAllowance.mockClear();
  answerQuestion.mockReset();
  answerQuestion.mockResolvedValue(answered());
  saveAnswer.mockReset();
  saveAnswer.mockImplementation(async (e: Record<string, unknown>) => ({
    id: "a-1",
    createdAt: new Date("2026-12-04T16:00:00Z"),
    flagged: null,
    sources: null,
    ...e,
  }));
  threadTurns.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function nothingRan() {
  expect(reserveAsk).not.toHaveBeenCalled();
  expect(answerQuestion).not.toHaveBeenCalled();
}

describe("🔴 who is refused, before anything is counted or asked", () => {
  it("anyone the agency guard refuses — a client login included", async () => {
    state.denied = NextResponse.json({ error: "Forbidden" }, { status: 403 });
    expect((await post({ question: "How are we doing?" })).status).toBe(403);
    expect((await get()).status).toBe(403);
    nothingRan();
  });

  it("a client the session cannot see", async () => {
    getClientForSession.mockResolvedValueOnce(null);
    expect((await post({ question: "How are we doing?" })).status).toBe(404);
    nothingRan();
  });

  it("🔴 a Reflexion client, even opened by a Growth Guild superadmin — the same 404", async () => {
    CLIENT = makeClient(REFLEXION);
    expect(state.session.agencyId).toBe(GG);
    expect((await post({ question: "How are we doing?" })).status).toBe(404);
    expect((await get()).status).toBe(404);
    nothingRan();
    expect(listAnswers).not.toHaveBeenCalled();
  });

  it("everyone, when the AI key is not set", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const res = await post({ question: "How are we doing?" });
    expect(res.status).toBe(503);
    nothingRan();
  });

  it("a request with no question, or extra fields", async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ question: "   " })).status).toBe(400);
    expect((await post({ question: "x".repeat(1001) })).status).toBe(400);
    expect((await post({ question: "ok?", agencyId: GG })).status).toBe(400);
    expect((await post({ question: "ok?", threadId: "not-a-thread" })).status).toBe(400);
    nothingRan();
  });

  it("a question that is only a person's details", async () => {
    const res = await post({ question: "jane@example.com" });
    expect(res.status).toBe(400);
    nothingRan();
  });

  it("a client with no ad account to answer from", async () => {
    connected.mockResolvedValueOnce({ meta: false, google: false, tiktok: false });
    expect((await post({ question: "How are we doing?" })).status).toBe(422);
    nothingRan();
  });
});

describe("the limits, counted in the ledger", () => {
  it("refuses for the rest of the day at the daily limit, with when it lifts", async () => {
    reserveAsk.mockResolvedValueOnce({ ok: false, reason: "daily_limit", allowance: allowance({ nextTier: null, todayUsed: 40 }) });
    const res = await post({ question: "How are we doing?" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    const body = await res.json();
    expect(body.error).toContain("today's 40 questions");
    expect(body.allowance.nextTier).toBeNull();
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it("🔴 fails closed when the ledger can't be written: nothing is asked", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    reserveAsk.mockRejectedValueOnce(new Error("relation ai_usage does not exist"));
    const res = await post({ question: "How are we doing?" });
    expect(res.status).toBe(503);
    expect(answerQuestion).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("reserves on the CLIENT's agency, with the connected platforms only", async () => {
    await post({ question: "How are we doing?" });
    expect(reserveAsk).toHaveBeenCalledWith(
      expect.objectContaining({ agencyId: GG, clientId: CLIENT.id, actor: "user-1" }),
    );
    expect(answerQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ platforms: ["meta", "tiktok"], tier: "full", history: [] }),
    );
  });
});

describe("an answer", () => {
  it("is counted when it is a full answer, and stored and returned with the meter", async () => {
    const res = await post({ question: "How did Meta do?" });
    expect(res.status).toBe(200);
    expect(finishUsage).toHaveBeenCalledWith(
      "u-1",
      expect.objectContaining({ status: "answered", counted: true, calls: 2, servedModel: "gpt-6.2-sol" }),
    );
    expect(saveAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: CLIENT.id, agencyId: GG, usageId: "u-1", question: "How did Meta do?", counted: true }),
    );
    const body = await res.json();
    expect(body.answer).toMatchObject({ status: "answered", tier: "full", counted: true, askedBy: "You" });
    expect(body.allowance).toMatchObject({ pool: 500 });
  });

  it("is not counted when it is quick, failed, can't answer, or asks for more", async () => {
    for (const [tier, status] of [
      ["quick", "answered"],
      ["full", "failed"],
      ["full", "cannot_answer"],
      ["full", "clarify"],
      ["full", "refused"],
    ] as const) {
      CLIENT = makeClient(GG);
      finishUsage.mockClear();
      reserveAsk.mockResolvedValueOnce({ ok: true, reservation: { usageId: "u-2", tier, allowance: allowance() } });
      answerQuestion.mockResolvedValueOnce(answered({ status, answer: status === "failed" ? "" : "…" }));
      await post({ question: "How did Meta do?" });
      expect(finishUsage, `${tier}/${status}`).toHaveBeenCalledWith("u-2", expect.objectContaining({ counted: false, status }));
    }
  });

  it("🔴 says why a question didn't go through, in plain words, where the answer would be", async () => {
    answerQuestion.mockResolvedValueOnce(
      answered({ status: "failed", answer: "", calls: 0, error: "OpenAI 401: Incorrect API key provided", failure: "key" }),
    );
    const res = await post({ question: "How did Meta do?" });
    const body = await res.json();
    expect(body.answer.status).toBe("failed");
    expect(body.answer.answer).toContain("turned down the dashboard's AI key");
    expect(saveAnswer).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", answer: body.answer.answer }));
    // The ledger keeps the raw error; the reader never sees it.
    expect(finishUsage).toHaveBeenCalledWith("u-1", expect.objectContaining({ calls: 0, error: "OpenAI 401: Incorrect API key provided" }));
    expect(body.answer.answer).not.toContain("401");

    // With no reason given, a general one — never an empty card.
    answerQuestion.mockResolvedValueOnce(answered({ status: "failed", answer: "", failure: null }));
    CLIENT = makeClient(GG);
    const plain = await (await post({ question: "How did Meta do?" })).json();
    expect(plain.answer.answer).toContain("problem on its side");
  });

  it("🔴 never sends or stores an email or phone number typed into the question", async () => {
    await post({ question: "Did jane@example.com or +1 512-555-0147 book after the ad?" });
    const sent = answerQuestion.mock.calls[0][0] as { question: string };
    expect(sent.question).toBe("Did [email removed] or [phone removed] book after the ad?");
    expect(saveAnswer).toHaveBeenCalledWith(expect.objectContaining({ question: sent.question }));
  });

  it("carries the earlier turns of a conversation, read for THIS client only", async () => {
    await post({ question: "And Google?", threadId: THREAD });
    expect(threadTurns).toHaveBeenCalledWith(CLIENT.id, THREAD);
    expect(answerQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ history: [{ question: "Earlier?", answer: "Earlier." }] }),
    );
    expect(saveAnswer).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD }));
  });

  it("is still shown when the history can't be written", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    saveAnswer.mockRejectedValueOnce(new Error("disk full"));
    const res = await post({ question: "How did Meta do?" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.answer.answer).toBe("Meta spent $2,847.32.");
    expect(body.warning).toContain("couldn't be saved");
    spy.mockRestore();
  });
});

describe("GET", () => {
  it("returns the history and the meter", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ configured: true, answers: [], allowance: { pool: 500 } });
    expect(listAnswers).toHaveBeenCalledWith(CLIENT.id);
  });
});
