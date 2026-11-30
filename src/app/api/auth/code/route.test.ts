import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@/db/schema";
import type { ResendResult, VerifyResult } from "@/lib/two-step";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/session";

/**
 * Step two of signing in — what `/api/auth/code` does with each answer from
 * `verifyChallenge` and `resendChallenge` (faked here; pinned on PGlite in
 * `lib/two-step.test.ts`): which answer issues a session, which sends the page
 * back to the password, what the wait is, and what lands in the audit log
 * under whose name.
 */

vi.mock("server-only", () => ({}));
// 🔴 Nothing here may reach a database — see `../route.test.ts`.
vi.mock("@/db", () => ({
  get db() {
    throw new Error("route tests do not reach the database");
  },
  schema: {},
}));

const verifyChallenge = vi.fn<(challengeId: string, code: string) => Promise<VerifyResult>>();
const resendChallenge = vi.fn<(challengeId: string, ip: string | null) => Promise<ResendResult>>();
vi.mock("@/lib/two-step", () => ({
  verifyChallenge: (challengeId: string, code: string) => verifyChallenge(challengeId, code),
  resendChallenge: (challengeId: string, ip: string | null) => resendChallenge(challengeId, ip),
}));

const touchLastLogin = vi.fn(async (id: string) => void id);
vi.mock("@/lib/users", () => ({
  touchLastLogin: (id: string) => touchLastLogin(id),
  allowedSlugsForUser: async () => [],
}));

const record = vi.fn(async (entry: unknown) => void entry);
vi.mock("@/lib/audit", () => ({
  record: (entry: unknown) => record(entry),
  requestContext: () => ({ ip: "203.0.113.9", userAgent: "vitest" }),
}));

const { POST } = await import("./route");

const DANA: User = {
  id: "dddddddd-0000-4000-8000-00000000000d",
  agencyId: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "dana@example.com",
  passwordHash: "scrypt$x",
  role: "superadmin",
  name: "Dana",
  status: "active",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  lastLoginAt: null,
  emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
  platformRole: null,
  twoStepAt: null,
};
const ACCOUNT = { userId: DANA.id, email: DANA.email, agencyId: DANA.agencyId };
const CHALLENGE = "c0c0c0c0-0000-4000-8000-0000000000c0";

let ipSeq = 0;
const call = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/auth/code", {
      method: "POST",
      headers: { "content-type": "application/json", "x-vercel-forwarded-for": `10.2.0.${++ipSeq}` },
      body: JSON.stringify(body),
    }),
  );
const verify = () => call({ challengeId: CHALLENGE, code: "123456" });
const resend = () => call({ challengeId: CHALLENGE, resend: true });

const entries = () => record.mock.calls.map(([e]) => e as { action: string; agencyId?: string | null; metadata?: unknown });

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", "route-test-secret");
  verifyChallenge.mockReset();
  resendChallenge.mockReset();
  touchLastLogin.mockClear();
  record.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("checking the code", () => {
  it("the right code: a session, a last login, and a login record that says two-step", async () => {
    verifyChallenge.mockResolvedValue({ status: "ok", user: DANA });
    const res = await verify();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, role: "superadmin", redirect: "/" });
    expect(verifyChallenge).toHaveBeenCalledWith(CHALLENGE, "123456");
    expect(await verifySessionToken(res.cookies.get(SESSION_COOKIE)?.value)).toMatchObject({ userId: DANA.id });
    expect(touchLastLogin).toHaveBeenCalledWith(DANA.id);
    expect(entries()).toEqual([
      expect.objectContaining({
        action: "auth.login",
        agencyId: DANA.agencyId,
        metadata: { userId: DANA.id, email: DANA.email, role: "superadmin", twoStep: true },
      }),
    ]);
  });

  it("🔴 never stamps last_login_at on an unconfirmed login", async () => {
    verifyChallenge.mockResolvedValue({ status: "ok", user: { ...DANA, emailVerifiedAt: null } });
    expect((await verify()).status).toBe(200);
    expect(touchLastLogin).not.toHaveBeenCalled();
  });

  it("🔴 a wrong code is recorded under the account and its agency", async () => {
    verifyChallenge.mockResolvedValue({ status: "wrong", error: "That code isn't right. 4 tries left.", restart: false, account: ACCOUNT });
    const res = await verify();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "That code isn't right. 4 tries left." });
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(entries()).toEqual([
      expect.objectContaining({
        action: "auth.code_wrong",
        agencyId: DANA.agencyId,
        metadata: { userId: DANA.id, email: DANA.email, restart: false },
      }),
    ]);
  });

  it("a dead code sends the page back to the password", async () => {
    verifyChallenge.mockResolvedValue({ status: "dead", error: "This sign-in has expired. Start again.", account: ACCOUNT });
    let res = await verify();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "This sign-in has expired. Start again.", restart: true });
    expect(entries()[0]).toMatchObject({ action: "auth.code_wrong", metadata: { userId: DANA.id, restart: true } });

    // No such sign-in at all: recorded, under nobody.
    record.mockClear();
    verifyChallenge.mockResolvedValue({ status: "dead", error: "This sign-in has expired. Start again.", account: null });
    res = await verify();
    expect(res.status).toBe(401);
    expect(entries()).toEqual([expect.objectContaining({ action: "auth.code_wrong", agencyId: null, metadata: { restart: true } })]);
  });

  it("the last wrong try of the day sends the page back too", async () => {
    verifyChallenge.mockResolvedValue({ status: "wrong", error: "Too many wrong codes today.", restart: true, account: ACCOUNT });
    expect(await (await verify()).json()).toMatchObject({ restart: true });
  });

  it("🔴 over the wrong-code cap: 429, back to the password, and recorded as a limit", async () => {
    verifyChallenge.mockResolvedValue({ status: "limited", error: "Too many wrong codes today.", account: ACCOUNT });
    const res = await verify();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ ok: false, error: "Too many wrong codes today.", restart: true });
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(entries()).toEqual([
      expect.objectContaining({
        action: "auth.code_limited",
        agencyId: DANA.agencyId,
        metadata: { userId: DANA.id, email: DANA.email, reason: "too_many_wrong" },
      }),
    ]);
  });
});

describe("sending a new code", () => {
  it("sent: the new challenge, and a resend record", async () => {
    resendChallenge.mockResolvedValue({ status: "sent", challengeId: "c-2", sentTo: "d***@example.com", account: ACCOUNT });
    const res = await resend();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, challengeId: "c-2", sentTo: "d***@example.com" });
    expect(resendChallenge).toHaveBeenCalledWith(CHALLENGE, "203.0.113.9");
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(entries()).toEqual([
      expect.objectContaining({ action: "auth.code_resent", agencyId: DANA.agencyId, metadata: { userId: DANA.id, email: DANA.email } }),
    ]);
    expect(verifyChallenge).not.toHaveBeenCalled();
  });

  it("too soon: 429 with the wait, and the page keeps its code", async () => {
    resendChallenge.mockResolvedValue({
      status: "wait",
      error: "Wait 20 seconds before asking for another code.",
      retryAfterMs: 19_400,
      account: ACCOUNT,
    });
    const res = await resend();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("20");
    expect(await res.json()).toEqual({ ok: false, error: "Wait 20 seconds before asking for another code." });
  });

  it("🔴 email failed: 503, no session, the last code still works — and it is recorded", async () => {
    resendChallenge.mockResolvedValue({
      status: "unsent",
      reason: "email_failed",
      error: "We couldn't send a new code. The last code we sent still works.",
      account: ACCOUNT,
    });
    const res = await resend();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "We couldn't send a new code. The last code we sent still works." });
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(entries()).toEqual([
      expect.objectContaining({
        action: "auth.code_failed",
        agencyId: DANA.agencyId,
        metadata: { userId: DANA.id, email: DANA.email, reason: "email_failed", resend: true },
      }),
    ]);
  });

  it("over the email cap: 429 with the wait, keeping the code; over the wrong cap: back to the password", async () => {
    resendChallenge.mockResolvedValue({
      status: "limited",
      reason: "too_many_codes",
      error: "We've sent too many sign-in codes. Use the newest one, or ask for another in 10 minutes.",
      retryAfterMs: 10 * 60_000,
      account: ACCOUNT,
    });
    let res = await resend();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("600");
    expect(await res.json()).not.toHaveProperty("restart");
    expect(entries()[0]).toMatchObject({ action: "auth.code_limited", metadata: { reason: "too_many_codes", resend: true } });

    resendChallenge.mockResolvedValue({ status: "limited", reason: "too_many_wrong", error: "Too many wrong codes today.", retryAfterMs: null, account: ACCOUNT });
    res = await resend();
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ restart: true });
  });

  it("a sign-in that can't be resent sends the page back to the password", async () => {
    resendChallenge.mockResolvedValue({ status: "dead", error: "This sign-in is more than 30 minutes old. Start again.", account: ACCOUNT });
    const res = await resend();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "This sign-in is more than 30 minutes old. Start again.", restart: true });
  });
});
