import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@/db/schema";
import type { StartResult } from "@/lib/two-step";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/session";

/**
 * The password step of a personal sign-in — what `/api/auth` does with each
 * answer from `startChallenge`. The codes themselves are pinned on PGlite in
 * `lib/two-step.test.ts`; here they are faked, so what is under test is the
 * route's decision: a code step, a 429, or — only when the code could not be
 * emailed — a session on the password alone.
 *
 * The shared password has its own file (`shared-password.test.ts`).
 */

vi.mock("server-only", () => ({}));
/*
 * 🔴 Nothing here may reach a database. Every module that would is faked
 * below; this turns one that slipped past them into a loud failure instead of
 * a connection to whatever a stray DATABASE_URL names.
 */
vi.mock("@/db", () => ({
  get db() {
    throw new Error("route tests do not reach the database");
  },
  schema: {},
}));

const verifyCredentials = vi.fn<(email: string, password: string) => Promise<User | null>>();
const touchLastLogin = vi.fn(async (id: string) => void id);
vi.mock("@/lib/users", () => ({
  verifyCredentials: (email: string, password: string) => verifyCredentials(email, password),
  touchLastLogin: (id: string) => touchLastLogin(id),
  getUserByEmail: async () => null,
  countActivatedOperators: async () => 1,
  allowedSlugsForUser: async () => ["acme"],
}));

const startChallenge = vi.fn<(user: unknown, opts: unknown) => Promise<StartResult>>();
vi.mock("@/lib/two-step", () => ({
  startChallenge: (user: unknown, opts: unknown) => startChallenge(user, opts),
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
  role: "agency",
  name: "Dana",
  status: "active",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  lastLoginAt: null,
  emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
  platformRole: null,
  twoStepAt: null,
};

/** A fresh source address per call, so the per-IP limiter never decides a test. */
let ipSeq = 0;
const call = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/auth", {
      method: "POST",
      headers: { "content-type": "application/json", "x-vercel-forwarded-for": `10.1.0.${++ipSeq}` },
      body: JSON.stringify(body),
    }),
  );
const signIn = () => call({ email: DANA.email, password: "correct horse" });

const actions = () => record.mock.calls.map(([e]) => (e as { action: string }).action);
const entry = (action: string) =>
  record.mock.calls.map(([e]) => e as { action: string; agencyId?: string | null; metadata?: unknown }).find((e) => e.action === action);

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", "route-test-secret");
  verifyCredentials.mockReset();
  verifyCredentials.mockResolvedValue(DANA);
  startChallenge.mockReset();
  touchLastLogin.mockClear();
  record.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a proved password", () => {
  it("gets a code step, not a session", async () => {
    startChallenge.mockResolvedValue({ status: "sent", challengeId: "c-1", sentTo: "d***@example.com" });
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, twoStep: true, challengeId: "c-1", sentTo: "d***@example.com" });
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(startChallenge).toHaveBeenCalledWith(DANA, { ip: "203.0.113.9" });
    expect(touchLastLogin).not.toHaveBeenCalled();
    expect(actions()).toEqual(["auth.code_sent"]);
    expect(entry("auth.code_sent")).toMatchObject({
      agencyId: DANA.agencyId,
      metadata: { userId: DANA.id, email: DANA.email },
    });
  });

  it("over the email cap with a code already out: that code, no session", async () => {
    startChallenge.mockResolvedValue({ status: "reused", challengeId: "c-5", sentTo: "d***@example.com" });
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, twoStep: true, challengeId: "c-5", sentTo: "d***@example.com", reused: true });
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(entry("auth.code_limited")?.metadata).toEqual({
      userId: DANA.id,
      email: DANA.email,
      reason: "too_many_codes",
      reused: true,
    });
  });

  it("🔴 over a cap: 429, the wait, and no session — never the password alone", async () => {
    startChallenge.mockResolvedValue({
      status: "limited",
      reason: "too_many_codes",
      error: "We've sent too many sign-in codes. Try again in 9 minutes.",
      retryAfterMs: 9 * 60_000,
    });
    let res = await signIn();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("540");
    expect(await res.json()).toEqual({ ok: false, error: "We've sent too many sign-in codes. Try again in 9 minutes." });
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(entry("auth.code_limited")?.metadata).toEqual({ userId: DANA.id, email: DANA.email, reason: "too_many_codes" });

    record.mockClear();
    startChallenge.mockResolvedValue({ status: "limited", reason: "too_many_wrong", error: "Too many wrong codes today.", retryAfterMs: null });
    res = await signIn();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(actions()).toEqual(["auth.code_limited"]);
    expect(touchLastLogin).not.toHaveBeenCalled();
  });

  it("🔴 a busy email provider: 503, try again in a minute, and no session — never the password alone", async () => {
    startChallenge.mockResolvedValue({
      status: "busy",
      reason: "email_busy",
      error: "We couldn't email your sign-in code just now. Try again in a minute.",
      retryAfterMs: 60_000,
    });
    const res = await signIn();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).toEqual({ ok: false, error: "We couldn't email your sign-in code just now. Try again in a minute." });
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(touchLastLogin).not.toHaveBeenCalled();
    expect(actions()).toEqual(["auth.code_failed"]);
    expect(entry("auth.code_failed")?.metadata).toEqual({ userId: DANA.id, email: DANA.email, reason: "email_busy" });
  });

  it("🔴 a used-up email quota: 503, no session — it can be burnt on purpose — and its own reason in the audit", async () => {
    startChallenge.mockResolvedValue({
      status: "busy",
      reason: "email_quota",
      error: "We can't email sign-in codes right now. Try again later, or ask your admin.",
      retryAfterMs: 60 * 60_000,
    });
    const res = await signIn();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("3600");
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(touchLastLogin).not.toHaveBeenCalled();
    expect(actions()).toEqual(["auth.code_failed"]);
    expect(entry("auth.code_failed")?.metadata).toEqual({ userId: DANA.id, email: DANA.email, reason: "email_quota" });
  });

  for (const reason of ["email_failed", "email_not_configured"] as const) {
    it(`🔴 ${reason}: signs in on the password alone, for 12 hours, and says so twice`, async () => {
      startChallenge.mockResolvedValue({ status: "unsent", reason });
      const res = await signIn();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, role: "agency", redirect: "/" });

      const token = res.cookies.get(SESSION_COOKIE)?.value;
      expect(await verifySessionToken(token)).toMatchObject({ userId: DANA.id, agencyId: DANA.agencyId, role: "agency" });
      // A password-only session is short: the next sign-in, with email back, passes a code.
      expect(res.cookies.get(SESSION_COOKIE)?.maxAge).toBe(12 * 60 * 60);
      expect(touchLastLogin).toHaveBeenCalledWith(DANA.id);

      expect(actions()).toEqual(["auth.code_failed", "auth.login"]);
      expect(entry("auth.code_failed")).toMatchObject({
        agencyId: DANA.agencyId,
        metadata: { userId: DANA.id, email: DANA.email, reason },
      });
      expect(entry("auth.login")).toMatchObject({
        agencyId: DANA.agencyId,
        metadata: { userId: DANA.id, email: DANA.email, role: "agency", twoStep: false, twoStepSkipped: reason },
      });
    });
  }

  it("a client login that skips the code still lands on its dashboard", async () => {
    verifyCredentials.mockResolvedValue({ ...DANA, role: "client" });
    startChallenge.mockResolvedValue({ status: "unsent", reason: "email_failed" });
    const res = await signIn();
    expect(await res.json()).toEqual({ ok: true, role: "client", redirect: "/c/acme" });
    expect(await verifySessionToken(res.cookies.get(SESSION_COOKIE)?.value)).toMatchObject({ slugs: ["acme"] });
  });
});

describe("before any code", () => {
  it("a wrong password never reaches the code step", async () => {
    verifyCredentials.mockResolvedValue(null);
    const res = await signIn();
    expect(res.status).toBe(401);
    expect(startChallenge).not.toHaveBeenCalled();
    expect(actions()).toEqual(["auth.login_failed"]);
  });

  it("nor does an unconfirmed address — not even when email is down", async () => {
    verifyCredentials.mockResolvedValue({ ...DANA, emailVerifiedAt: null });
    startChallenge.mockResolvedValue({ status: "unsent", reason: "email_failed" });
    const res = await signIn();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ needsVerification: true });
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(startChallenge).not.toHaveBeenCalled();
  });
});
